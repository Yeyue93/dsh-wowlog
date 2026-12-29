/**
 * WCL approximate benchmark helpers for dsh-wowlog.
 *
 * Privacy contract: this module NEVER sends local log contents, local player names,
 * local stat values or file paths to Warcraft Logs.  Requests only contain public
 * ranking query parameters (encounter/class/spec/metric/region) and public report
 * coordinates (report code + fight id + fight start/end) for damage-taken sampling.
 *
 * Two API backends are supported:
 *  - V2 (default when OAuth credentials exist in wcl-api.json): Warcraft Logs
 *    GraphQL client API (`/api/v2/client`) with an OAuth client-credentials
 *    token. Public rankings come from Encounter.characterRankings, the real
 *    parse score from Character.encounterRankings.ranks[].rankPercent, and
 *    DTPS from Report.table(dataType: DamageTaken).
 *  - V1 (fallback, legacy): forever REST API with an `api_key`, documented
 *    below for existing users.
 *
 * The numbers are estimates, not official scores for the local player:
 *  - DPS / HPS (v0.10 spec-curve): class and spec are inferred locally from the
 *    player's own ability kit (conservative: hybrid/insufficient evidence means
 *    "spec unknown" and no score; tanks are not graded on DPS/HPS; only the
 *    primary metric of a confident spec is scored). For that spec we read the
 *    GLOBAL (no region filter) characterRankings pages, locate the local value
 *    in the dense ranking values, and interpolate between the real WCL
 *    rankPercent scores of ~8 public rows (Character.encounterRankings anchors).
 *    Too few real anchors means no score rather than a fabricated one.
 *  - DTPS: WCL has no direct ranking metric for damage taken, so it stays a
 *    low-percentile reference sampled from public damage-taken tables.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';

export const WCL_CLASSES = [
  { id: 1, en: 'Death Knight', zh: '死亡骑士', specs: [1, 2, 3] },
  { id: 2, en: 'Druid', zh: '德鲁伊', specs: [1, 2, 3, 4] },
  { id: 3, en: 'Hunter', zh: '猎人', specs: [1, 2, 3] },
  { id: 4, en: 'Mage', zh: '法师', specs: [1, 2, 3] },
  { id: 5, en: 'Monk', zh: '武僧', specs: [1, 2, 3] },
  { id: 6, en: 'Paladin', zh: '圣骑士', specs: [1, 2, 3] },
  { id: 7, en: 'Priest', zh: '牧师', specs: [1, 2, 3] },
  { id: 8, en: 'Rogue', zh: '潜行者', specs: [1, 2, 3, 4] },
  { id: 9, en: 'Shaman', zh: '萨满祭司', specs: [1, 2, 3] },
  { id: 10, en: 'Warlock', zh: '术士', specs: [1, 2, 3] },
  { id: 11, en: 'Warrior', zh: '战士', specs: [1, 2, 3, 4] },
  { id: 12, en: 'Demon Hunter', zh: '恶魔猎手', specs: [1, 2] },
  { id: 13, en: 'Evoker', zh: '唤魔师', specs: [1, 2, 3] },
];
const CLASS_BY_ID = new Map(WCL_CLASSES.map((c) => [c.id, c]));

// Ability-name fingerprints.  A player's own damage/heal/cast/aura names are
// matched against these; weights are intentionally simple and explainable.
const FINGERPRINTS = {
  1: {
    '死亡之握': 4, '冰霜疫病': 4, '血之疫病': 4, '鲜血打击': 4, '心脏打击': 4, '灵界打击': 4, '死亡缠绕': 3, '凋零缠绕': 4,
    '寒冰锁链': 3, '冰冷触摸': 4, '暗影打击': 4, '天灾打击': 4, '枯萎凋零': 4, '符文分流': 2, '鲜血符文': 2, '符文打击': 4,
  },
  2: {
    '星火术': 4, '月火术': 4, '虫群': 3, '回春术': 4, '滋养': 4, '生命绽放': 4, '野性成长': 3, '爪击': 3, '撕碎': 3, '割伤': 3,
    '裂伤': 4, '重殴': 3, '横扫': 2, '飓风': 3, '纠缠根须': 2, '自然之握': 2, '树皮术': 2, '熊形态': 4, '猎豹形态': 3, '枭兽形态': 3, '愤怒': 2,
  },
  3: {
    '自动射击': 5, '猛禽一击': 4, '毒蛇钉刺': 4, '猎人印记': 4, '召唤雄鹰': 3, '献祭陷阱': 3, '陆行鸟踢击': 3, '猫鼬撕咬': 3,
    '瞄准射击': 4, '奥术射击': 3, '急速射击': 2, '乱射': 2, '多重射击': 2, '爆炸陷阱': 2, '冰霜陷阱': 2, '稳固射击': 4, '杀戮命令': 4, '奇美拉射击': 4,
  },
  4: {
    '奥术飞弹': 4, '奥术冲击': 3, '奥术愤怒': 4, '火焰冲击': 4, '火球术': 4, '炎爆术': 4, '热力迸发': 4, '点燃': 3, '寒冰箭': 4, '冰枪术': 3,
    '冰锥术': 3, '奥术强化': 2, '飞弹连射': 3, '冰冻之脉': 3, '寒冰护体': 2, '闪现术': 2, '烈焰风暴': 3, '暴风雪': 3,
  },
  5: {
    '猛虎掌': 4, '贯日击': 4, '幻灭踢': 4, '醉酿投': 4, '氤氲之雾': 4, '抚慰之雾': 3, '旭日东升踢': 4, '怒雷破': 4, '轮回之触': 4,
    '升腾之雾': 3, '雷光聚神茶': 3, '万佛朝宗': 4, '金钟罩': 3, '幻灭猛击': 4, '移花接木': 3,
  },
  6: {
    '神圣打击': 4, '奉献': 2, '神圣之盾': 3, '圣疗术': 3, '保护祝福': 3, '命令圣印': 3, '命令审判': 3, '愤怒审判': 3, '复仇之怒': 3,
    '圣光闪现': 3, '圣光术': 3, '神圣恳求': 2, '正义盾击': 4, '公正之盾': 3, '十字军打击': 3, '神圣风暴': 3, '驱邪术': 3, '神圣愤怒': 2,
    '王者祝福': 2, '智慧祝福': 2, '愤怒之锤': 3, '审判': 2, '圣佑术': 3,
  },
  7: {
    '治疗祷言': 4, '强效治疗术': 4, '真言术：盾': 4, '真言术：韧': 2, '恢复': 2, '次级治疗术': 3, '治疗术': 2, '心灵专注': 3, '暗言术：痛': 4,
    '暗言术：灭': 4, '精神鞭笞': 4, '心灵震爆': 3, '吸血鬼的拥抱': 3, '惩击': 3, '神圣新星': 3, '苦修': 4, '暗影形态': 3, '心灵之火': 2,
  },
  8: {
    '背刺': 4, '邪恶攻击': 4, '剔骨': 4, '剑刃乱舞': 3, '切割': 3, '潜行': 2, '锁喉': 3, '毒伤': 3, '毁伤': 3, '出血': 3,
    '暗影步': 2, '伺机待发': 2, '致命毒药': 3, '速效毒药': 2, '佯攻': 3, '消失': 2, '绞杀': 3,
  },
  9: {
    '治疗波': 4, '次级治疗波': 4, '激流': 4, '水之护盾': 3, '大地之盾': 3, '法力之潮图腾': 3, '风怒武器': 4, '风暴打击': 4, '烈焰震击': 4,
    '闪电箭': 4, '闪电链': 3, '地震术': 3, '熔岩爆裂': 4, '元素掌握': 3, '火元素图腾': 3, '根基图腾': 3, '妖术': 2, '灵魂连接图腾': 3,
    '漩涡武器': 2, '雷霆风暴': 2, '治疗链': 4, '自然迅捷': 2, '熔岩图腾': 2, '宁静图腾': 2, '复生': 2,
  },
  10: {
    '暗影箭': 4, '腐蚀术': 4, '献祭': 1, '痛苦诅咒': 4, '厄运诅咒': 3, '放逐术': 3, '恐惧': 2, '生命分流': 3, '恶魔皮肤': 2,
    '召唤地狱猎犬': 4, '吸取灵魂': 3, '灼热之痛': 3, '混乱之箭': 4, '献祭光环': 2, '暗影烈焰': 3, '火焰之雨': 2, '召唤小鬼': 2,
    '召唤魅魔': 2, '召唤虚空行者': 2, '灵魂链接': 2, '恶魔变形': 2, '痛苦无常': 4, '暗影之怒': 3,
  },
  11: {
    '盾牌猛击': 4, '破甲攻击': 4, '撕裂': 3, '复仇': 2, '斩杀': 3, '雷霆一击': 2, '盾牌格挡': 3, '挫志怒吼': 2, '英勇打击': 2, '顺劈斩': 2,
    '战斗怒吼': 3, '血性狂暴': 2, '致死打击': 4, '嗜血': 3, '旋风斩': 3, '鲁莽': 2, '盾墙': 3, '挑战怒吼': 2, '压制': 3, '盾牌反傷': 2,
  },
  12: {
    '混乱打击': 4, '恶魔之咬': 4, '眼棱': 4, '刃舞': 4, '复仇回避': 3, '恶魔变形': 2, '邪能冲撞': 2, '灵魂劈裂': 4, '幽魂炸弹': 4,
    '锁链咒符': 3, '沉默咒符': 3, '恶魔尖刺': 3, '灵魂残片': 2, '献祭光环': 2,
  },
  13: {
    '活化烈焰': 4, '碧蓝打击': 4, '火焰吐息': 4, '永恒之涌': 4, '裂解': 4, '深呼吸': 3, '翡翠之花': 4, '回溯': 3, '红玉新生法池': 3,
    '精神之花': 3, '龙焰术': 3, '青翠之拥': 3, '翡翠交融': 3, '时序烈焰': 3, '侵蚀': 2,
  },
};

const MAX_EVIDENCE = 6;

// Spec fingerprints (same evidence lists as the workbench's icons) and the exact
// English spec names accepted by WCL's `characterRankings(specName: ...)`.
// A score is only produced for the metric that belongs to the inferred spec role.
export const WCL_SPEC_DEFS = {
  1: [
    { key: 'blood', zh: '鲜血', en: 'Blood', role: 'tank', strong: ['鲜血打击', '心脏打击', '灵界打击', '鲜血符文', '符文分流', '吸血鬼之血'], weak: ['死亡之握', '亡者复生', '凋零缠绕'] },
    { key: 'frost', zh: '冰霜', en: 'Frost', role: 'dps', strong: ['冰霜打击', '湮灭', '冰霜之柱', '凛风冲击', '冰霜疫病'], weak: ['寒冰锁链', '冰冷触摸'] },
    { key: 'unholy', zh: '邪恶', en: 'Unholy', role: 'dps', strong: ['天灾打击', '暗影打击', '召唤石像鬼', '邪恶虫群', '枯萎凋零'], weak: ['凋零缠绕', '死亡缠绕', '爆发'] },
  ],
  2: [
    { key: 'balance', zh: '平衡', en: 'Balance', role: 'dps', strong: ['星火术', '月火术', '枭兽形态', '星辰坠落', '飓风', '日蚀', '月蚀'], weak: ['虫群', '愤怒', '纠缠根须'] },
    { key: 'feral', zh: '野性', en: 'Feral', role: 'tank', strong: ['裂伤', '撕碎', '割伤', '横扫', '重殴', '凶猛撕咬', '低吼', '熊形态', '猎豹形态'], weak: ['爪击', '槌击'] },
    { key: 'restoration', zh: '恢复', en: 'Restoration', role: 'heal', strong: ['回春术', '滋养', '生命绽放', '野性成长', '宁静', '树皮术', '迅捷治愈'], weak: ['愈合', '百花齐放', '自然迅捷'] },
  ],
  3: [
    // WCL's API identifier has no space: specName: "BeastMastery".
    { key: 'beastmastery', zh: '兽王', en: 'BeastMastery', role: 'dps', strong: ['狂野怒火', '野兽之心', '胁迫', '召唤雄鹰', '杀戮命令', '野兽守护'], weak: ['召唤宠物', '治疗宠物', '宠物'] },
    { key: 'marksmanship', zh: '射击', en: 'Marksmanship', role: 'dps', strong: ['瞄准射击', '奇美拉射击', '稳固射击', '准备就绪', '多重射击'], weak: ['奥术射击', '猎人印记', '急速射击'] },
    { key: 'survival', zh: '生存', en: 'Survival', role: 'dps', strong: ['爆炸射击', '黑箭', '陷阱发射器', '陆行鸟踢击', '猛禽一击', '猫鼬撕咬'], weak: ['毒蛇钉刺', '陷阱', '屠戮'] },
  ],
  4: [
    { key: 'arcane', zh: '奥术', en: 'Arcane', role: 'dps', strong: ['奥术冲击', '奥术弹幕', '奥术强化', '奥术愤怒', '气定神闲'], weak: ['奥术飞弹', '奥术智慧', '法术偷取', '镜像'] },
    { key: 'fire', zh: '火焰', en: 'Fire', role: 'dps', strong: ['火球术', '炎爆术', '热力迸发', '点燃', '烈焰风暴', '活动炸弹', '燃烧', '灼烧'], weak: ['火焰冲击'] },
    { key: 'frost', zh: '冰霜', en: 'Frost', role: 'dps', strong: ['寒冰箭', '冰枪术', '寒冰护体', '冰冻之脉', '暴风雪', '寒冰屏障', '冰霜新星'], weak: ['冰锥术', '霜寒刺骨'] },
  ],
  5: [
    { key: 'brewmaster', zh: '酒仙', en: 'Brewmaster', role: 'tank', strong: ['醉酿投', '幻灭踢', '金钟罩', '醉拳', '活血酒', '火焰之息', '玄牛之赐'], weak: ['猛虎掌', '幻灭猛击'] },
    { key: 'mistweaver', zh: '织雾', en: 'Mistweaver', role: 'heal', strong: ['氤氲之雾', '抚慰之雾', '升腾之雾', '雷光聚神茶', '复苏之雾', '作茧缚命', '还魂术'], weak: ['猛虎掌'] },
    { key: 'windwalker', zh: '踏风', en: 'Windwalker', role: 'dps', strong: ['旭日东升踢', '怒雷破', '轮回之触', '万佛朝宗', '风火雷电', '升龙霸', '移花接木'], weak: ['幻灭踢', '怒雷'] },
  ],
  6: [
    { key: 'holy', zh: '神圣', en: 'Holy', role: 'heal', strong: ['圣光术', '圣疗术', '神圣震击', '圣光道标', '神圣之光', '黎明圣光'], weak: ['圣光闪现', '神圣恳求', '神圣祈祷'] },
    { key: 'protection', zh: '防护', en: 'Protection', role: 'tank', strong: ['正义盾击', '公正之盾', '复仇者之盾', '神圣之盾', '盾牌格挡', '保护祝福', '以盾为誓', '钢铁信条', '盾牌壁垒'], weak: ['奉献', '神圣守卫', '远古列王守卫'] },
    { key: 'retribution', zh: '惩戒', en: 'Retribution', role: 'dps', strong: ['十字军打击', '神圣风暴', '命令圣印', '命令审判', '愤怒之锤', '公正之锤', '神圣打击', '愤怒审判'], weak: ['制裁之锤', '复仇之怒', '驱邪术'] },
  ],
  7: [
    { key: 'discipline', zh: '戒律', en: 'Discipline', role: 'heal', strong: ['痛苦压制', '能量灌注', '精神专注', '苦修', '真言术：盾'], weak: ['真言术：韧', '神圣新星', '心灵专注'] },
    { key: 'holy', zh: '神圣', en: 'Holy', role: 'heal', strong: ['强效治疗术', '治疗祷言', '治疗之环', '光明之泉', '圣言术：静', '神圣化身'], weak: ['次级治疗术', '治疗术', '恢复', '快速治疗'] },
    { key: 'shadow', zh: '暗影', en: 'Shadow', role: 'dps', strong: ['暗言术：痛', '暗言术：灭', '精神鞭笞', '心灵震爆', '吸血鬼的拥抱', '暗影形态', '噬灵疫病'], weak: ['心灵惊骇', '精神分流', '暗影恶魔'] },
  ],
  8: [
    { key: 'assassination', zh: '刺杀', en: 'Assassination', role: 'dps', strong: ['毁伤', '毒伤', '锁喉', '致命毒药', '冷血', '毒化', '仇杀'], weak: ['速效毒药', '割裂', '淬毒'] },
    { key: 'combat', zh: '战斗', en: 'Combat', role: 'dps', strong: ['邪恶攻击', '剑刃乱舞', '冲动', '杀戮盛宴', '还击'], weak: ['剔骨', '切割', '剑专精', '锤专精'] },
    { key: 'subtlety', zh: '敏锐', en: 'Subtlety', role: 'dps', strong: ['暗影步', '伺机待发', '预谋', '暗影之舞', '伏击', '背刺'], weak: ['潜行', '出血', '消失', '暗影斗篷'] },
  ],
  9: [
    { key: 'elemental', zh: '元素', en: 'Elemental', role: 'dps', strong: ['熔岩爆裂', '雷霆风暴', '元素掌握', '元素冲击', '地震术', '闪电链'], weak: ['闪电箭', '烈焰震击', '火元素图腾', '熔岩图腾'] },
    { key: 'enhancement', zh: '增强', en: 'Enhancement', role: 'dps', strong: ['风暴打击', '风怒武器', '漩涡武器', '熔岩猛击', '野性狼魂'], weak: ['乱舞', '风剪', '风暴之怒'] },
    { key: 'restoration', zh: '恢复', en: 'Restoration', role: 'heal', strong: ['治疗波', '次级治疗波', '激流', '治疗链', '大地之盾', '法力之潮图腾'], weak: ['水之护盾', '自然迅捷', '治疗之涌'] },
  ],
  10: [
    { key: 'affliction', zh: '痛苦', en: 'Affliction', role: 'dps', strong: ['腐蚀术', '痛苦无常', '痛苦诅咒', '吸取生命', '生命虹吸', '痛苦灾祸', '腐蚀之种'], weak: ['灵魂汲取', '恐惧', '暗影掌握'] },
    { key: 'demonology', zh: '恶魔学识', en: 'Demonology', role: 'dps', strong: ['召唤恶魔卫士', '恶魔卫士', '恶魔形态', '恶魔增效', '恶魔支配', '召唤地狱火', '召唤恶魔'], weak: ['灵魂链接', '魔典', '恶魔之怒'] },
    { key: 'destruction', zh: '毁灭', en: 'Destruction', role: 'dps', strong: ['暗影箭', '烧尽', '献祭', '混乱之箭', '灵魂之火', '燃烧', '火焰之雨', '暗影烈焰'], weak: ['灼热之痛', '灾祸'] },
  ],
  11: [
    { key: 'arms', zh: '武器', en: 'Arms', role: 'dps', strong: ['致死打击', '撕裂', '压制', '斩杀', '破甲攻击', '横扫攻击', '反击风暴'], weak: ['战斗怒吼', '断筋', '巨人打击'] },
    { key: 'fury', zh: '狂暴', en: 'Fury', role: 'dps', strong: ['嗜血', '暴怒', '狂乱', '死亡之愿', '鲁莽', '血涌'], weak: ['英勇打击', '旋风斩', '猛击', '顺劈斩'] },
    { key: 'protection', zh: '防护', en: 'Protection', role: 'tank', strong: ['盾牌猛击', '盾牌格挡', '盾墙', '复仇', '雷霆一击', '盾击', '震荡猛击'], weak: ['嘲讽', '防御姿态', '盾牌反伤'] },
  ],
  12: [
    { key: 'havoc', zh: '浩劫', en: 'Havoc', role: 'dps', strong: ['混乱打击', '恶魔之咬', '眼棱', '刃舞', '混沌新星', '恶魔变形', '复仇回避'], weak: ['横扫', '献祭光环', '邪能冲撞'] },
    { key: 'vengeance', zh: '复仇', en: 'Vengeance', role: 'tank', strong: ['裂魂', '灵魂裂劈', '幽魂炸弹', '恶魔尖刺', '地狱火撞击', '烈火烙印', '灵魂劈砍'], weak: ['恶魔变形', '邪能毁灭'] },
  ],
  13: [
    { key: 'devastation', zh: '湮灭', en: 'Devastation', role: 'dps', strong: ['火焰吐息', '永恒之吐息', '裂解', '碧蓝打击', '狂龙之怒', '深呼吸'], weak: ['青铜龙的祝福', '灭杀'] },
    { key: 'preservation', zh: '恩护', en: 'Preservation', role: 'heal', strong: ['翡翠之花', '回响', '梦境吐息', '翡翠精华', '回溯', '精神之花', '抚慰之光'], weak: ['火焰吐息'] },
    { key: 'augmentation', zh: '增辉', en: 'Augmentation', role: 'dps', strong: ['黑檀之力', '地壳激变', '炽火龙鳞', '预言', '亘古吐息', '龙人学识', '时空守卫'], weak: [] },
  ],
};

function collectAbilityNames(p) {
  const names = new Set();
  for (const map of [p.dmgAb, p.healAb, p.castAb, p.auras]) {
    if (!map) continue;
    for (const a of map.values()) if (a && a.name) names.add(String(a.name));
  }
  return names;
}

/** Infer a class per player from that player's own ability fingerprints. */
export function inferPlayerClass(p) {
  const names = collectAbilityNames(p);
  const scored = [];
  for (const cls of WCL_CLASSES) {
    const fp = FINGERPRINTS[cls.id] || {};
    let score = 0;
    const matched = [];
    for (const n of names) {
      if (fp[n]) { score += fp[n]; matched.push({ name: n, weight: fp[n] }); }
    }
    if (score > 0) {
      matched.sort((a, b) => b.weight - a.weight || a.name.localeCompare(b.name));
      scored.push({ classId: cls.id, className: cls.zh, classEn: cls.en, score, evidence: matched.map((m) => m.name) });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  const top = scored[0] || null;
  const second = scored[1] || null;
  if (!top) {
    return { classId: null, className: '未识别', classEn: '', score: 0, confidence: 'low', confidenceScore: 0, evidence: [], runnerUp: null };
  }
  const runnerRatio = second ? second.score / top.score : 0;
  const confidenceScore = Math.round(Math.max(0, Math.min(1, (top.score >= 8 ? 0.55 : 0.25) + Math.min(top.evidence.length, 5) * 0.07 + (1 - Math.min(1, runnerRatio)) * 0.10)) * 100) / 100;
  const confidence = top.score >= 8 && runnerRatio <= 0.62 ? 'high' : top.score >= 4 && runnerRatio < 0.9 ? 'medium' : 'low';
  return {
    classId: top.classId, className: top.className, classEn: top.classEn, score: top.score,
    confidence, confidenceScore, evidence: top.evidence.slice(0, MAX_EVIDENCE),
    runnerUp: second ? { classId: second.classId, className: second.className, score: second.score } : null,
  };
}

/**
 * Infer a spec from the player's own full ability-name set.  A weak-only match
 * (or a tie) is reported as uncertain instead of guessing a spec to score with.
 */
export function inferPlayerSpec(p, classInf, row) {
  const unknown = {
    specKey: null, specZh: '', specEn: '', specRole: null, specConfidence: 'unknown', specScore: 0,
    specMargin: 0, specStrongHits: 0, specWeakHits: 0, specEvidence: [], specGuessZh: '', roleHint: '',
  };
  const defs = classInf && classInf.classId ? (WCL_SPEC_DEFS[classInf.classId] || []) : [];
  if (!p || !defs.length) return unknown;
  const names = collectAbilityNames(p);
  const dps = Number(row && row.dps) || 0; const hps = Number(row && row.hps) || 0; const dtps = Number(row && row.dtps) || 0;
  let roleHint = 'dps';
  if (hps > 0 && hps >= Math.max(20, dps * 1.2)) roleHint = 'heal';
  // A noisy hint only breaks near-ties; spec-specific ability hits always dominate.
  else if (dtps >= 80 && dtps >= dps * 0.5) roleHint = 'tank';
  // Only compare specs that can actually perform the hinted role: a tank is
  // never graded as a DPS spec just because it has a retribution cooldown, and
  // an off-healing DPS is not forced into a healer spec.  If the hinted role has
  // no evidence at all the result stays unknown (never a guessed score).
  const candidates = defs.filter((def) => def.role === roleHint);
  const scored = candidates.map((def) => {
    const strongHits = def.strong.filter((n) => names.has(n));
    const weakHits = def.weak.filter((n) => names.has(n));
    const baseScore = strongHits.length * 4 + weakHits.length;
    const roleBonus = def.role === roleHint ? 2 : 0;
    return { def, strongHits, weakHits, baseScore, total: baseScore + roleBonus };
  }).sort((a, b) => b.total - a.total || b.baseScore - a.baseScore || a.def.key.localeCompare(b.def.key));
  if (!scored.length) return { ...unknown, roleHint };
  const best = scored[0]; const second = scored[1] || null;
  const margin = best.total - (second ? second.total : 0);
  // Strong defining abilities from two specs of the same role = a hybrid /
  // ambiguous build.  Do not award a spec-specific score on a coin flip.
  // A second spec with only one incidental strong ability (e.g. Marksmanship's
  // Aimed Shot showing up in a Beast Mastery log) is not enough to veto a
  // clearly leading primary spec; require at least two independent strong hits.
  const mixed = !!(second && second.strongHits.length >= 2 && second.baseScore >= best.baseScore * 0.5);
  // Confidence uses only real ability hits (not the role bonus).
  let confidence = 'low';
  if (mixed) confidence = 'low';
  else if (best.strongHits.length >= 2 && margin >= 2) confidence = 'high';
  else if (best.strongHits.length >= 1 && (margin >= 2 || !second || second.baseScore === 0)) confidence = 'medium';
  const guess = best.def.zh;
  if (confidence === 'low') {
    return { ...unknown, specGuessZh: guess, roleHint, specScore: best.baseScore, specMargin: margin, specStrongHits: best.strongHits.length, specWeakHits: best.weakHits.length, specEvidence: [...best.strongHits, ...best.weakHits] };
  }
  return {
    specKey: best.def.key, specZh: best.def.zh, specEn: best.def.en, specRole: best.def.role,
    specConfidence: confidence, specScore: best.baseScore, specMargin: margin,
    specStrongHits: best.strongHits.length, specWeakHits: best.weakHits.length,
    specEvidence: [...best.strongHits, ...best.weakHits], specGuessZh: guess, roleHint,
  };
}

export function wclSpecOverridesPath(env = process.env) {
  return env.DSH_WOWLOG_SPEC_OVERRIDES || path.join(dshHomeDir(env), 'storages', 'dsh-wowlog', 'wcl-spec-overrides.json');
}

/**
 * Normalize local manual spec corrections.  Accepted forms:
 *   { "角色名": "奥术" }
 *   { "overrides": { "角色名": "奥术" } }
 *   { "overrides": [{ "name": "角色名", "spec": "奥术" }] }
 * A key may be the full swappable name (e.g. 角色名-服务器-普通-CN) or just the
 * character name; matching is exact or `<key>-` prefix.  Invalid entries are
 * ignored.  Overrides are local-only and never sent to WCL.
 */
function normalizeOverrideRegion(value) {
  const r = String(value || '').trim().toUpperCase();
  if (!r) return '';
  if (['GLOBAL', 'WORLD', 'ALL', '*'].includes(r)) return 'GLOBAL';
  return /^[A-Z]{2,8}$/.test(r) ? r : '';
}

function normalizeOverrideEncounters(value) {
  let arr = value;
  if (typeof arr === 'number') arr = [arr];
  else if (typeof arr === 'string') arr = arr.split(/[,\s，]+/);
  if (!Array.isArray(arr)) return [];
  return [...new Set(arr.map((x) => Number(x)).filter((x) => Number.isInteger(x) && x > 0))].sort((a, b) => a - b);
}

function parseOverrideEntry(name, raw) {
  const n = String(name || '').trim();
  if (!n || n.startsWith('_')) return null;
  if (typeof raw === 'string') return raw.trim() ? { name: n, spec: raw.trim(), curveRegion: '', encounters: [] } : null;
  if (!raw || typeof raw !== 'object') return null;
  const spec = String(raw.spec || raw.specZh || raw.zh || raw.en || '').trim();
  if (!spec) return null;
  return {
    name: n, spec,
    curveRegion: normalizeOverrideRegion(raw.curveRegion !== undefined ? raw.curveRegion : (raw.rankRegion !== undefined ? raw.rankRegion : raw.region)),
    encounters: normalizeOverrideEncounters(raw.encounters !== undefined ? raw.encounters : (raw.curveEncounters !== undefined ? raw.curveEncounters : (raw.encounterIds !== undefined ? raw.encounterIds : raw.encounterId))),
  };
}

export function loadSpecOverrides(cfg = {}) {
  let raw = cfg.specOverrides;
  if (raw === undefined || raw === null) {
    const p = cfg.specOverridesPath
      || (cfg.configPath ? path.join(path.dirname(cfg.configPath), 'wcl-spec-overrides.json') : wclSpecOverridesPath());
    raw = readConfigFile(p);
  }
  if (raw && !Array.isArray(raw) && typeof raw === 'object' && raw.overrides !== undefined) raw = raw.overrides;
  const out = [];
  if (Array.isArray(raw)) {
    for (const e of raw) {
      if (!e || typeof e !== 'object') continue;
      const entry = parseOverrideEntry(e.name || e.player || e.character, e);
      if (entry) out.push(entry);
    }
  } else if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw)) {
      const entry = parseOverrideEntry(k, v);
      if (entry) out.push(entry);
    }
  }
  return out;
}

/** Effective reference region for one player in one encounter. Manual per-encounter overrides win. */
export function specCurveRegionFor(name, encounterId, cfg = {}, overrides = null) {
  const fallback = specCurveRegion(cfg);
  const list = Array.isArray(overrides) ? overrides : loadSpecOverrides(cfg || {});
  const rn = String(name || '').trim().toLowerCase();
  if (!rn) return fallback;
  const hit = list.find((o) => {
    if (!o || !o.curveRegion) return false;
    const k = String(o.name || '').trim().toLowerCase();
    if (!k || !(rn === k || rn.startsWith(k + '-'))) return false;
    return !o.encounters || !o.encounters.length || o.encounters.includes(Number(encounterId));
  });
  return hit ? hit.curveRegion : fallback;
}

function findSpecDef(defs, input) {
  const s = String(input || '').trim().toLowerCase();
  if (!s) return null;
  return (defs || []).find((d) => d.key.toLowerCase() === s || d.zh.toLowerCase() === s || d.en.toLowerCase() === s) || null;
}

/** Infer classes and specs for the summary rows (one profile per active player). */
export function inferProfiles(seg, rows, overrides = []) {
  const ov = loadSpecOverrides({ specOverrides: overrides || [] });
  const out = [];
  for (const r of rows || []) {
    const p = seg.players.get(r.guid);
    if (!p) continue;
    const inf = inferPlayerClass(p);
    let spec = inferPlayerSpec(p, inf, r);
    // Local manual correction is authoritative: user-confirmed spec replaces
    // the fingerprint result for this character, even when the log is a
    // hybrid of several specs' abilities.  `specRole` follows the chosen spec.
    if (ov.length && inf.classId) {
      const rn = String(r.name || '').trim().toLowerCase();
      const hit = rn ? ov.find((o) => {
        const k = o.name.toLowerCase();
        return rn === k || rn.startsWith(k + '-');
      }) : null;
      const def = hit ? findSpecDef(WCL_SPEC_DEFS[inf.classId] || [], hit.spec) : null;
      if (def) {
        const names = collectAbilityNames(p);
        const strongHits = def.strong.filter((n) => names.has(n));
        const weakHits = def.weak.filter((n) => names.has(n));
        spec = {
          ...spec,
          specKey: def.key, specZh: def.zh, specEn: def.en, specRole: def.role,
          specConfidence: 'high', specScore: strongHits.length * 4 + weakHits.length, specMargin: 0,
          specStrongHits: strongHits.length, specWeakHits: weakHits.length,
          specEvidence: [...strongHits, ...weakHits], specGuessZh: def.zh, roleHint: def.role,
          specSource: 'manual', specOverride: true,
        };
      }
    }
    out.push({ guid: r.guid, name: r.name, ...inf, ...spec });
  }
  return out;
}

/**
 * One stable class/spec profile per player for the whole log.
 *
 * Per-fight fingerprints can flip when a player dies early, swaps gear or
 * joins late (e.g. a paladin looks Retribution on one pull and Protection on
 * another).  The page format must not change from fight to fight, so we anchor
 * each player to the newest successful encounter they actually participated
 * in, then fall back to newer wiped pulls.  That makes every fight page use the
 * same class colour, spec icon and WCL curve as the latest kill for that
 * player.  Manual overrides still win (see inferProfiles).
 */
export function canonicalProfiles(model, cfg = {}) {
  const ov = loadSpecOverrides(cfg || {});
  const segs = (model && Array.isArray(model.segments) ? model.segments : []).filter((s) =>
    s && s.isEncounter && Number(s.encounterId) > 0 && s.players && typeof s.players.get === 'function');
  const successful = segs.filter((s) => Number(s.success) === 1).sort((a, b) => Number(b.id) - Number(a.id));
  const rest = segs.filter((s) => Number(s.success) !== 1).sort((a, b) => Number(b.id) - Number(a.id));
  const out = new Map();
  for (const seg of [...successful, ...rest]) {
    const durationSec = Math.max(0, Number(seg.durationMs) || 0) / 1000;
    if (!(durationSec > 0)) continue;
    const rows = [];
    for (const [guid, p] of seg.players.entries()) {
      if (!p) continue;
      if (!(Number(p.damage) > 0 || Number(p.heal) > 0 || Number(p.taken) > 0 || Number(p.casts) > 0 || Number(p.deaths) > 0 || collectAbilityNames(p).size > 0)) continue;
      rows.push({
        guid, name: p.name || '',
        dps: Math.round((Number(p.damage) || 0) / durationSec),
        hps: Math.round((Number(p.heal) || 0) / durationSec),
        dtps: Math.round((Number(p.taken) || 0) / durationSec),
      });
    }
    for (const prof of inferProfiles(seg, rows, ov)) {
      if (!out.has(prof.guid)) out.set(prof.guid, { ...prof, profileFromSeg: seg.id, profileFromEncounter: Number(seg.encounterId) });
    }
  }
  return out;
}

/** Small, serialisable subset attached to /summary rows for consistent UI. */
export function publicProfile(p) {
  if (!p) return null;
  return {
    guid: p.guid, name: p.name,
    classId: p.classId, className: p.className, classEn: p.classEn,
    specKey: p.specKey, specZh: p.specZh, specEn: p.specEn, specRole: p.specRole,
    specConfidence: p.specConfidence, specGuessZh: p.specGuessZh,
    specSource: p.specSource || 'fingerprint', specOverride: !!p.specOverride,
    profileFromSeg: p.profileFromSeg, profileFromEncounter: p.profileFromEncounter,
  };
}

/**
 * Percentile rank of `value` in `samples`.
 * Default: share of samples below value (higher value = higher percentile).
 * lowerIsBetter: share of samples ABOVE value (higher result = less DTPS = better).
 * Ties receive half credit so a constant pool is not biased to 0 or 100.
 */
export function percentileRank(value, samples, lowerIsBetter = false) {
  const v = Number(value);
  const arr = (samples || []).map(Number).filter((x) => Number.isFinite(x));
  if (!arr.length || !Number.isFinite(v)) return null;
  let below = 0; let above = 0; let equal = 0;
  for (const x of arr) {
    if (x < v) below += 1; else if (x > v) above += 1; else equal += 1;
  }
  const pct = lowerIsBetter ? ((above + 0.5 * equal) / arr.length) * 100 : ((below + 0.5 * equal) / arr.length) * 100;
  return Math.round(pct * 10) / 10;
}

/* ------------------------------ config / cache ------------------------------ */

export function dshHomeDir(env = process.env) {
  return env.DSH_HOME || path.join(os.homedir(), '.dsh');
}
export function wclConfigPath(env = process.env) {
  return path.join(dshHomeDir(env), 'storages', 'dsh-wowlog', 'wcl.json');
}
export function wclCredentialsPath(env = process.env) {
  return path.join(dshHomeDir(env), 'storages', 'dsh-wowlog', 'wcl-api.json');
}

function numberOr(v, dflt) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : dflt;
}

function clampIntOr(v, min, max, dflt) {
  if (v === undefined || v === null || v === '') return dflt;
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : dflt;
}

function readConfigFile(file) {
  // Windows PowerShell 5 `Set-Content -Encoding UTF8` writes a BOM; tolerate it.
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return {}; }
}

const DEFAULT_TOKEN_URL = 'https://www.warcraftlogs.com/oauth/token';
const DEFAULT_V2_URL = 'https://forever.warcraftlogs.com/api/v2/client';

/** Which Warcraft Logs API a config object targets. Older/config-less callers stay on V1. */
export function apiVersionOf(cfg) {
  return cfg && cfg.apiVersion === 'v2' ? 'v2' : 'v1';
}

let proxyCache;
export function detectSystemProxy() {
  if (process.env.DSH_WOWLOG_PROXY) return process.env.DSH_WOWLOG_PROXY.trim();
  if (process.env.HTTPS_PROXY || process.env.https_proxy) return String(process.env.HTTPS_PROXY || process.env.https_proxy).trim();
  if (process.platform !== 'win32') return '';
  if (proxyCache !== undefined) return proxyCache;
  proxyCache = '';
  try {
    const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
    const enable = execFileSync('reg', ['query', key, '/v', 'ProxyEnable'], { encoding: 'utf8', windowsHide: true, timeout: 3000 });
    if (!/ProxyEnable\s+REG_DWORD\s+0x1\b/i.test(enable)) return proxyCache;
    const out = execFileSync('reg', ['query', key, '/v', 'ProxyServer'], { encoding: 'utf8', windowsHide: true, timeout: 3000 });
    const m = out.match(/ProxyServer\s+REG_SZ\s+(.+)/i);
    if (!m) return proxyCache;
    const raw = m[1].trim();
    let server = raw;
    if (/=/.test(raw)) {
      const parts = Object.fromEntries(raw.split(';').map((s) => s.split('=').map((x) => x.trim())).filter((kv) => kv.length === 2));
      server = parts.https || parts.http || parts.socks || raw;
    }
    if (server && !/^[a-z]+:\/\//i.test(server)) server = 'http://' + server;
    // curl also understands socks5:// / socks5h:// when configured explicitly.
    proxyCache = server;
  } catch { /* no proxy available */ }
  return proxyCache;
}

export function loadWclConfig(env = process.env) {
  const file = wclConfigPath(env);
  const fileCfg = readConfigFile(file);
  const credPath = wclCredentialsPath(env);
  const credCfg = readConfigFile(credPath);
  const baseUrl = String(env.DSH_WCL_BASE_URL || fileCfg.baseUrl || 'https://forever.warcraftlogs.com').replace(/\/+$/, '');
  const apiKey = String(env.DSH_WCL_API_KEY || fileCfg.apiKey || '').trim();
  const clientId = String(env.DSH_WCL_CLIENT_ID || credCfg.clientId || fileCfg.clientId || '').trim();
  const clientSecret = String(env.DSH_WCL_CLIENT_SECRET || credCfg.clientSecret || fileCfg.clientSecret || '').trim();
  const forced = String(env.DSH_WCL_API_VERSION || fileCfg.apiVersion || '').trim().toLowerCase();
  // V2 is the preferred backend whenever an OAuth client pair is configured.
  // `apiKey` remains a V1-only legacy credential; it never silently upgrades.
  const apiVersion = forced === 'v1' ? 'v1' : forced === 'v2' ? 'v2' : ((clientId && clientSecret) ? 'v2' : 'v1');
  return {
    configPath: file,
    credentialsPath: credPath,
    apiVersion,
    apiKey,
    clientId,
    clientSecret,
    tokenUrl: String(env.DSH_WCL_TOKEN_URL || fileCfg.tokenUrl || DEFAULT_TOKEN_URL),
    v2Url: String(env.DSH_WCL_V2_URL || fileCfg.v2Url || DEFAULT_V2_URL),
    region: String(env.DSH_WCL_REGION || fileCfg.region || 'TW').toUpperCase(),
    baseUrl,
    proxy: String(env.DSH_WOWLOG_PROXY || fileCfg.proxy || detectSystemProxy() || '').trim(),
    cacheDir: env.DSH_WOWLOG_WCL_CACHE || path.join(dshHomeDir(env), 'storages', 'dsh-wowlog', 'wcl-cache'),
    cacheTtlMs: numberOr(fileCfg.cacheTtlHours, 12) * 3600 * 1000,
    dtpsReports: Math.min(8, Math.max(2, Math.round(numberOr(fileCfg.dtpsReports, 5)))),
    leaderboardPages: Math.min(10, Math.max(1, Math.round(numberOr(env.DSH_WCL_LEADERBOARD_PAGES || fileCfg.leaderboardPages, 5)))),
    scoreAnchors: Math.min(16, Math.max(2, Math.round(numberOr(env.DSH_WCL_SCORE_ANCHORS || fileCfg.scoreAnchors, 8)))),
    // v0.11 log-level ranking pipeline (adaptive pages / few anchors / 24h shared curves).
    rankMaxPages: clampIntOr(env.DSH_WCL_MAX_PAGES !== undefined && env.DSH_WCL_MAX_PAGES !== '' ? env.DSH_WCL_MAX_PAGES : fileCfg.maxPages, 1, 20, 20),
    rankAnchors: clampIntOr(env.DSH_WCL_RANK_ANCHORS !== undefined && env.DSH_WCL_RANK_ANCHORS !== '' ? env.DSH_WCL_RANK_ANCHORS : fileCfg.rankAnchors, 2, 16, 9),
    referenceTtlMs: numberOr(env.DSH_WCL_CURVE_TTL_HOURS || fileCfg.curveTtlHours, 24) * 3600 * 1000,
    budgetMargin: Math.max(0, Math.round(numberOr(env.DSH_WCL_BUDGET_MARGIN || fileCfg.budgetMargin, 30))),
    timeoutMs: Math.min(60000, Math.max(3000, Math.round(numberOr(fileCfg.timeoutSeconds, 18) * 1000))),
    curlBin: env.DSH_WOWLOG_CURL || 'curl.exe',
  };
}

/* ------------------------------ HTTP via curl ------------------------------ */

class WclError extends Error {
  constructor(kind, message, status) { super(message); this.name = 'WclError'; this.kind = kind; this.status = status; }
}

function redact(text, keys) {
  let s = String(text ?? '');
  const list = Array.isArray(keys) ? keys : [keys];
  for (const key of list) {
    if (key) s = s.split(key).join('***').split(encodeURIComponent(key)).join('***');
  }
  return s;
}

function createLimiter(max) {
  let active = 0; const queue = [];
  function next() {
    if (active >= max || !queue.length) return;
    active += 1;
    const { fn, resolve, reject } = queue.shift();
    Promise.resolve().then(fn).then(resolve, reject).finally(() => { active -= 1; next(); });
  }
  return (fn) => new Promise((resolve, reject) => { queue.push({ fn, resolve, reject }); next(); });
}
const wclLimit = createLimiter(6);
const tokenCache = new Map();
const tokenInFlight = new Map();

// Circuit breaker for network/auth failures so one offline sample batch does not wait for dozens of timeouts.
let fatal = null;
let rateState = null;
const rankTimers = new Map();
const rankRunning = new Map();
const FATAL_COOLDOWN_MS = 15000;
const QUOTA_COOLDOWN_MS = 10 * 60 * 1000;
export function resetWclRuntime() {
  fatal = null; rateState = null; proxyCache = undefined;
  for (const t of rankTimers.values()) { try { clearTimeout(t); } catch { /* ignore */ } }
  rankTimers.clear(); rankRunning.clear();
  memCache.clear(); zoneMem.clear();
  specMemCache.clear(); specInFlight.clear();
  dtpsMemCache.clear(); dtpsInFlight.clear();
  tokenCache.clear(); tokenInFlight.clear();
}
function checkFatal() {
  if (!fatal) return;
  if (fatal.kind === 'quota') {
    if (Date.now() < Number(fatal.until || 0)) throw new WclError('quota', fatal.message, fatal.status);
    fatal = null;
    return;
  }
  if (Date.now() - fatal.at < FATAL_COOLDOWN_MS) throw new WclError(fatal.kind, fatal.message, fatal.status);
  fatal = null;
}
function noteFatal(err) {
  if (!err || (err.kind !== 'network' && err.kind !== 'auth' && err.kind !== 'quota')) return;
  if (err.kind === 'quota') {
    if (fatal && fatal.kind === 'quota' && Number(fatal.until || 0) > Date.now()) return;
    fatal = { at: Date.now(), until: Number(err.until) || (Date.now() + QUOTA_COOLDOWN_MS), kind: 'quota', message: err.message, status: err.status };
    return;
  }
  if (fatal && Date.now() - fatal.at < FATAL_COOLDOWN_MS) return; // don't extend the cooldown for every queued failure
  fatal = { at: Date.now(), kind: err.kind, message: err.message, status: err.status };
}

function noteRateLimit(rl) {
  if (!rl || typeof rl !== 'object') return;
  const limit = Number(rl.limitPerHour); const spent = Number(rl.pointsSpentThisHour); const resetIn = Number(rl.pointsResetIn);
  if (!Number.isFinite(spent) || spent < 0) return;
  const now = Date.now();
  const prevReset = rateState && rateState.resetAt > now ? rateState.resetAt : 0;
  // WCL occasionally reports a slightly different countdown across concurrent
  // calls; keep the later reset boundary for the same quota window.
  const resetAt = Number.isFinite(resetIn) && resetIn >= 0 ? Math.max(prevReset, now + resetIn * 1000) : prevReset;
  rateState = {
    limitPerHour: Number.isFinite(limit) && limit > 0 ? limit : (rateState && rateState.limitPerHour) || 1000,
    spent,
    resetAt: resetAt || now + QUOTA_COOLDOWN_MS,
    seenAt: now,
  };
}
function quotaUntil() {
  if (rateState && rateState.resetAt > Date.now() + 1000) return rateState.resetAt;
  return Date.now() + QUOTA_COOLDOWN_MS;
}

async function curlGetJson(urlObj, cfg) {
  const timeoutSec = Math.max(3, Math.ceil(cfg.timeoutMs / 1000));
  const args = ['-sS', '--compressed', '--max-time', String(timeoutSec), '--connect-timeout', '8', '-K', '-', '-w', '\n%{http_code}'];
  if (cfg.proxy) args.push('-x', cfg.proxy);
  const urlText = urlObj.toString().replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return new Promise((resolve, reject) => {
    let child;
    try { child = spawn(cfg.curlBin, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch (e) { reject(new WclError('network', '无法启动 curl 访问 WCL：' + redact(e.message, cfg.apiKey))); return; }
    let out = ''; let err = ''; let settled = false;
    const finish = (fn) => { if (settled) return; settled = true; clearTimeout(timer); fn(); };
    const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } finish(() => reject(new WclError('network', 'WCL 请求超时'))); }, (timeoutSec + 3) * 1000);
    child.on('error', (e) => finish(() => reject(new WclError('network', '无法启动 curl：' + redact(e.message, cfg.apiKey)))));
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { out += d; if (out.length > 32 * 1024 * 1024) { try { child.kill(); } catch { /* ignore */ } finish(() => reject(new WclError('network', 'WCL 响应过大'))); } });
    child.stderr.on('data', (d) => { err += d; if (err.length > 8192) err = err.slice(-8192); });
    child.on('close', (code) => finish(() => {
      if (code !== 0) {
        const clean = redact(err || ('curl exit ' + code), cfg.apiKey).replace(/\s+/g, ' ').trim().slice(0, 260);
        reject(new WclError('network', '无法连接 WCL 公共 API（请检查网络或代理）：' + clean));
        return;
      }
      const s = out.replace(/\r\n/g, '\n');
      const cut = s.lastIndexOf('\n');
      const status = cut >= 0 ? Number(s.slice(cut + 1).trim()) : NaN;
      const body = cut >= 0 ? s.slice(0, cut) : s;
      if (!Number.isFinite(status)) { reject(new WclError('network', 'WCL 返回了无法解析的响应')); return; }
      if (status >= 400) {
        let msg = '';
        try { const j = JSON.parse(body); msg = j.error || j.message || (typeof j === 'string' ? j : ''); } catch { msg = body.slice(0, 200); }
        msg = redact(msg || ('HTTP ' + status), cfg.apiKey).replace(/\s+/g, ' ').slice(0, 240);
        if (status === 429 && /point limit exceeded/i.test(msg)) {
          const quotaErr = new WclError('quota', `WCL 数据库点数配额已用完（${msg}）。请等待 WCL 重置配额后再刷新参考数据；冷却期间不会重复请求 WCL。`, status);
          quotaErr.until = Date.now() + QUOTA_COOLDOWN_MS;
          reject(quotaErr);
          return;
        }
        const kind = (status === 401 || status === 403) ? 'auth' : (status === 429 || status >= 500 ? 'network' : 'http');
        reject(new WclError(kind, `WCL HTTP ${status}${msg ? '：' + msg : ''}`, status));
        return;
      }
      try { resolve(JSON.parse(body)); }
      catch { reject(new WclError('parse', 'WCL 响应不是有效 JSON')); }
    }));
    try { child.stdin.end(`url = "${urlText}"\nheader = "Accept: application/json"\n`); }
    catch { /* child may have already failed */ }
  });
}

async function wclGet(cfg, pathname, params = {}) {
  checkFatal();
  const urlObj = new URL(pathname, cfg.baseUrl + '/');
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') urlObj.searchParams.set(k, String(v));
  urlObj.searchParams.set('api_key', cfg.apiKey);
  try {
    return await wclLimit(() => { checkFatal(); return curlGetJson(urlObj, cfg); });
  } catch (e) {
    if (e && (e.kind === 'network' || e.kind === 'auth' || e.kind === 'quota')) noteFatal(e);
    throw e;
  }
}

/* --------------------------- WCL V2: OAuth + GraphQL --------------------------- */

/**
 * Obtain (and memoise until shortly before expiry) an OAuth access token via the
 * client_credentials flow. Tokens live only in memory: they are never written to
 * the cache dir or logged, and are redacted from any error text.
 */
async function getV2Token(cfg) {
  const key = `${cfg.tokenUrl}|${cfg.clientId}`;
  const hit = tokenCache.get(key);
  if (hit && hit.expiresAt > Date.now() + 30000) return hit.token;
  tokenCache.delete(key);
  if (tokenInFlight.has(key)) return tokenInFlight.get(key);
  const p = (async () => {
    const basic = Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`, 'utf8').toString('base64');
    const timeoutMs = Math.max(3000, Number(cfg.timeoutMs) || 18000);
    let resp;
    try {
      resp = await fetch(cfg.tokenUrl, {
        method: 'POST',
        headers: {
          Authorization: 'Basic ' + basic,
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: 'grant_type=client_credentials',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      const detail = redact(e && e.message ? e.message : e, [cfg.clientSecret, basic]).replace(/\s+/g, ' ').slice(0, 200);
      throw new WclError('network', '无法连接 WCL V2 OAuth 获取访问令牌（请检查网络或代理）：' + detail);
    }
    const text = await resp.text().catch(() => '');
    if (!resp.ok) {
      let detail = '';
      try { const j = JSON.parse(text); detail = j.error_description || j.message || j.error || ''; } catch { detail = text.slice(0, 160); }
      detail = redact(detail || ('HTTP ' + resp.status), [cfg.clientSecret, basic]).replace(/\s+/g, ' ').slice(0, 200);
      if (resp.status === 429 || resp.status >= 500) {
        throw new WclError('network', `WCL V2 OAuth 暂时不可用 HTTP ${resp.status}${detail ? '：' + detail : ''}`, resp.status);
      }
      throw new WclError('auth', `WCL V2 OAuth 凭证无效或被拒绝（HTTP ${resp.status}${detail ? '：' + detail : ''}）`, resp.status);
    }
    let j;
    try { j = JSON.parse(text); } catch { throw new WclError('parse', 'WCL V2 OAuth 响应不是有效 JSON'); }
    const token = j && typeof j.access_token === 'string' ? j.access_token : '';
    if (!token) throw new WclError('auth', 'WCL V2 OAuth 响应缺少 access_token，请检查 clientId/clientSecret 是否正确。');
    const ttlSec = Math.max(60, Number(j.expires_in) || 3600);
    tokenCache.set(key, { token, expiresAt: Date.now() + ttlSec * 1000 });
    return token;
  })().finally(() => { tokenInFlight.delete(key); });
  tokenInFlight.set(key, p);
  return p;
}

function isQuotaMessage(message) {
  return /rate limit|too many requests|throttl|point limit|points? (?:limit|quota|budget)?\s*exceeded|quota|database points|points remaining|points? (?:exhausted|depleted)|out of .*points/i.test(String(message || ''));
}

// WCL reports two related but separate budgets: the documented API
// rateLimitData points, and an internal "database points" bucket that can
// answer with HTTP 200 + GraphQL error `no database points remaining` while
// rateLimitData still shows plenty left. Treat both as a temporary quota wait;
// for database points probe again at most every 10 minutes because their reset
// window is not exposed by rateLimitData.
function quotaRetryUntil(message) {
  const until = quotaUntil();
  if (/database points|points remaining/i.test(String(message || ''))) {
    return Math.min(until, Date.now() + 10 * 60 * 1000);
  }
  return until;
}

function graphqlDetail(j) {
  if (!j || typeof j !== 'object') return '';
  if (Array.isArray(j.errors)) {
    const msg = j.errors.filter(Boolean).map((e) => (e && e.message) || '').filter(Boolean).join('; ');
    if (msg) return msg;
  }
  return j.error || j.error_description || j.message || '';
}

/**
 * Execute a single GraphQL document against the V2 client endpoint.
 * Public queries only; variables never contain local player names/values/logs.
 */
async function wclGraphql(cfg, query, variables) {
  checkFatal();
  try {
    return await wclLimit(async () => {
      checkFatal();
      const token = await getV2Token(cfg);
      const secrets = [token, cfg.clientSecret, cfg.clientId];
      const timeoutMs = Math.max(3000, Number(cfg.timeoutMs) || 18000);
      let resp;
      try {
        resp = await fetch(cfg.v2Url, {
          method: 'POST',
          headers: {
            Authorization: 'Bearer ' + token,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({ query, variables: variables || {} }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (e) {
        const detail = redact(e && e.message ? e.message : e, secrets).replace(/\s+/g, ' ').slice(0, 200);
        throw new WclError('network', '无法连接 WCL V2 GraphQL（请检查网络或代理）：' + detail);
      }
      const text = await resp.text().catch(() => '');
      if (!resp.ok) {
        if (resp.status === 401 || resp.status === 403) tokenCache.delete(`${cfg.tokenUrl}|${cfg.clientId}`);
        let detail = '';
        try { detail = graphqlDetail(JSON.parse(text)); } catch { detail = text.slice(0, 160); }
        detail = redact(detail || ('HTTP ' + resp.status), secrets).replace(/\s+/g, ' ').slice(0, 220);
        if (resp.status === 429 || isQuotaMessage(detail)) {
          const err = new WclError('quota', `WCL 数据库点数配额已用完（${detail}）。请等待 WCL 重置配额后再刷新参考数据；冷却期间不会重复请求 WCL。`, resp.status);
          err.until = quotaRetryUntil(detail);
          throw err;
        }
        if (resp.status === 401 || resp.status === 403) {
          throw new WclError('auth', `WCL V2 GraphQL 认证失败 HTTP ${resp.status}${detail ? '：' + detail : ''}`, resp.status);
        }
        if (resp.status === 400) {
          throw new WclError('graphql', `WCL V2 GraphQL 请求被拒绝 HTTP 400${detail ? '：' + detail : ''}`, resp.status);
        }
        throw new WclError('network', `WCL V2 HTTP ${resp.status}${detail ? '：' + detail : ''}`, resp.status);
      }
      let body;
      try { body = JSON.parse(text); } catch { throw new WclError('parse', 'WCL V2 响应不是有效 JSON'); }
      noteRateLimit(body && body.data && body.data.rateLimitData);
      const gqlErrors = Array.isArray(body && body.errors) ? body.errors.filter(Boolean) : [];
      if (gqlErrors.length) {
        const msg = redact(graphqlDetail(body) || '未知 GraphQL 错误', secrets).replace(/\s+/g, ' ').slice(0, 220);
        if (isQuotaMessage(msg)) {
          const err = new WclError('quota', `WCL 数据库点数配额已用完（${msg}）。请等待 WCL 重置配额后再刷新参考数据；冷却期间不会重复请求 WCL。`);
          err.until = quotaRetryUntil(msg);
          throw err;
        }
        // An expired/revoked token can surface as a GraphQL auth error; drop the cached token.
        if (/unauthori[sz]ed|invalid token|token (?:has )?expired|not authenticated/i.test(msg)) {
          tokenCache.delete(`${cfg.tokenUrl}|${cfg.clientId}`);
          throw new WclError('auth', `WCL V2 GraphQL 访问令牌无效（${msg}）`);
        }
        throw new WclError('graphql', `WCL V2 GraphQL 返回错误：${msg}`);
      }
      if (!body || body.data === undefined || body.data === null) throw new WclError('graphql', 'WCL V2 GraphQL 响应缺少 data');
      return body.data;
    });
  } catch (e) {
    if (e && (e.kind === 'network' || e.kind === 'auth' || e.kind === 'quota')) noteFatal(e);
    throw e;
  }
}

/* ------------------------------ cache ------------------------------ */

const memCache = new Map();
const inFlight = new Map();

function cacheFile(cfg, encounterId, classId) {
  // V1 ("class-v3"): v2 divided the normalized `total` by duration a second time;
  // v3 also stores actual WCL parse scores for stratified reference samples.
  // V2 ("class-v4"): GraphQL/OAuth pool shape. Kept separate so a V1 pool is
  // never mistaken for a V2 pool (and vice versa).
  const prefix = apiVersionOf(cfg) === 'v2' ? 'class-v4' : 'class-v3';
  return path.join(cfg.cacheDir, `${prefix}-${encounterId}-${cfg.region}-${classId}.json`);
}
function cacheKey(cfg, encounterId, classId) {
  const endpoint = apiVersionOf(cfg) === 'v2' ? (cfg.v2Url || DEFAULT_V2_URL) : cfg.baseUrl;
  return `${apiVersionOf(cfg)}|${endpoint}|${cfg.region}|${encounterId}|${classId}`;
}

function validBlob(blob, cfg, encounterId, cls, ttlMs) {
  const v2 = apiVersionOf(cfg) === 'v2';
  const versionOk = v2 ? (blob && blob.version === 4 && blob.apiVersion === 'v2') : (blob && blob.version === 3);
  return versionOk && blob.encounterId === encounterId && blob.region === cfg.region && blob.classId === cls.id &&
    Array.isArray(blob.dps) && Array.isArray(blob.hps) && Array.isArray(blob.dtps) &&
    Array.isArray(blob.dpsRefs) && Array.isArray(blob.hpsRefs) && (blob.dpsRefs.length > 0 || blob.hpsRefs.length > 0) &&
    (Date.now() - Number(blob.fetchedAt || 0)) < ttlMs;
}

function loadCached(cfg, encounterId, cls, force) {
  if (force) return null;
  const key = cacheKey(cfg, encounterId, cls.id);
  const mem = memCache.get(key);
  if (validBlob(mem, cfg, encounterId, cls, cfg.cacheTtlMs)) return mem;
  if (mem) memCache.delete(key);
  try {
    const blob = JSON.parse(fs.readFileSync(cacheFile(cfg, encounterId, cls.id), 'utf8'));
    if (validBlob(blob, cfg, encounterId, cls, cfg.cacheTtlMs)) { memCache.set(key, blob); return blob; }
  } catch { /* cache miss */ }
  return null;
}
async function saveCache(cfg, encounterId, cls, blob) {
  memCache.set(cacheKey(cfg, encounterId, cls.id), blob);
  try {
    await fsp.mkdir(cfg.cacheDir, { recursive: true });
    const file = cacheFile(cfg, encounterId, cls.id);
    const tmp = file + '.' + process.pid + '.tmp';
    await fsp.writeFile(tmp, JSON.stringify(blob), 'utf8');
    await fsp.rename(tmp, file);
  } catch { /* cache is an optimisation; ignore disk failures */ }
}

/* ------------------------- per-log frozen match snapshots ------------------------- */

// The user-facing rule is intentionally simple: the first time a log/fight is
// matched it is written here and all later reads reuse that frozen result. Class
// reference pools still have a 12h cache, but it must never silently change a
// fight that was already matched. Only an explicit force/manual refresh replaces
// this snapshot. The snapshot lives beside the WCL cache (never sent anywhere).
function matchSnapshotDir(cfg) { return path.join(cfg.cacheDir, 'matches'); }
function matchSnapshotFile(cfg, logFile) {
  const abs = path.resolve(String(logFile || ''));
  const norm = process.platform === 'win32' ? abs.toLowerCase() : abs;
  const hash = createHash('sha1').update(norm).digest('hex');
  return path.join(matchSnapshotDir(cfg), hash + '.json');
}
export function matchFightKey(seg, encounterId) {
  const id = seg && seg.id !== undefined && seg.id !== null ? String(seg.id) : '0';
  const start = seg && seg.start !== undefined && seg.start !== null ? String(seg.start) : '';
  return `${id}|${Number(encounterId)}|${start}`;
}
function snapshotResult(result) {
  if (!result || typeof result !== 'object') return result;
  const clean = { ...result };
  delete clean.fromSnapshot;
  delete clean.refreshFailed;
  delete clean.refreshError;
  delete clean.frozenAt;
  return clean;
}
function withSnapshot(result, entry, extra = {}) {
  const out = {
    ...result,
    fromSnapshot: extra.fromSnapshot !== undefined ? !!extra.fromSnapshot : true,
    frozenAt: Number(entry && entry.savedAt) || Date.now(),
  };
  if (extra.refreshFailed) {
    out.refreshFailed = true;
    out.refreshError = String(extra.refreshError || '');
  }
  return out;
}
function readSnapshot(cfg, logFile, fightKey) {
  if (!logFile) return null;
  try {
    const blob = JSON.parse(fs.readFileSync(matchSnapshotFile(cfg, logFile), 'utf8'));
    const entry = blob && blob.version === 1 && blob.fights && blob.fights[fightKey];
    return entry && entry.result && entry.result.available === true ? entry : null;
  } catch { return null; }
}
async function saveSnapshot(cfg, logFile, seg, encounterId, encounterName, result) {
  const file = matchSnapshotFile(cfg, logFile);
  let blob = { version: 1, fights: {} };
  try {
    const old = JSON.parse(await fsp.readFile(file, 'utf8'));
    if (old && old.version === 1 && old.fights && typeof old.fights === 'object') blob = old;
  } catch { /* first snapshot for this log */ }
  const now = Date.now();
  const key = matchFightKey(seg, encounterId);
  const entry = {
    savedAt: now,
    segId: seg && seg.id !== undefined ? seg.id : 0,
    encounterId: Number(encounterId),
    encounterName: encounterName || (result && result.encounter && result.encounter.name) || '',
    result: snapshotResult(result),
  };
  blob.version = 1;
  blob.updatedAt = now;
  blob.fights[key] = entry;
  // Keep the per-log file tiny even if a log accumulates many pulls.
  const keys = Object.keys(blob.fights);
  if (keys.length > 80) {
    keys.sort((a, b) => Number(blob.fights[b].savedAt || 0) - Number(blob.fights[a].savedAt || 0));
    for (const k of keys.slice(60)) delete blob.fights[k];
  }
  try {
    await fsp.mkdir(matchSnapshotDir(cfg), { recursive: true });
    const tmp = file + '.' + process.pid + '.' + now + '.tmp';
    await fsp.writeFile(tmp, JSON.stringify(blob), 'utf8');
    await fsp.rename(tmp, file);
  } catch { /* snapshots are best-effort; never fail an already computed result */ }
  return entry;
}

/* ------------------------------ class pool ------------------------------ */

function addUnique(list, seen, value) { if (Number.isFinite(value) && value > 0 && !seen.has(value)) { seen.add(value); list.push(value); } }

function interleaveGroups(groups, perGroup) {
  // groups: array of arrays; take indices spread across each group, round-robin across groups.
  const prepared = groups.map((g) => {
    const n = g.length;
    if (!n) return [];
    const idx = [];
    for (let i = 0; i < perGroup; i++) idx.push(Math.round((i / Math.max(1, perGroup - 1)) * (n - 1)));
    const uniq = [...new Set(idx)];
    return uniq.map((i) => g[i]);
  });
  const out = [];
  for (let i = 0; i < perGroup; i++) for (const g of prepared) if (g[i]) out.push(g[i]);
  return out;
}

function pickDtpsCandidates(groups, count) {
  // groups: [{spec, rows:[ranking rows]}]; pick up to `count` unique reports spread across specs/ranks.
  const chosen = []; const seenReports = new Set();
  const add = (cand) => {
    if (!cand || !cand.reportID || cand.fightID === undefined || cand.fightID === null) return false;
    const key = String(cand.reportID);
    if (seenReports.has(key)) return false;
    seenReports.add(key); chosen.push(cand); return true;
  };
  const prepared = [];
  for (const g of groups) {
    const rows = (g.rows || []).filter((r) => r && r.reportID && r.fightID !== undefined && r.fightID !== null);
    prepared.push(interleaveGroups([rows.map((r) => ({ reportID: r.reportID, fightID: r.fightID, spec: g.spec, metric: g.metric }))], 4));
  }
  // Spread picks across specs: first pick from spec A, then B, then C, then rank-spread picks from each.
  for (let qi = 0; qi < 4 && chosen.length < count; qi++) {
    for (const picks of prepared) {
      if (picks[qi] && add(picks[qi]) && chosen.length >= count) break;
    }
  }
  if (chosen.length < count) {
    for (let qi = 0; qi < 100 && chosen.length < count; qi++) {
      for (const g of groups) {
        const rows = g.rows || [];
        const idx = Math.floor((qi / 100) * Math.max(0, rows.length - 1));
        if (!rows[idx]) continue;
        if (add({ reportID: rows[idx].reportID, fightID: rows[idx].fightID, spec: g.spec, metric: g.metric }) && chosen.length >= count) break;
      }
    }
  }
  return chosen;
}

/* ------------------------------ actual WCL parse scores ------------------------------ */

// For each spec + metric we fetch a small, rank-spread set of public ranking rows
// (top / middle / bottom of the first public page) and read those exact report/fight
// parses for their real WCL score. Three per spec+metric keeps a cold class well
// inside the legacy API's database-point budget; the class pool is then cached 12 h.
const PARSE_SAMPLES_PER_SPEC = 3;
const zoneMem = new Map();
const zoneInFlight = new Map();

function zoneCacheFile(cfg) { return path.join(cfg.cacheDir, `zones-v1-${cfg.region}.json`); }

async function fetchZoneMap(cfg, force) {
  const key = cfg.baseUrl + '|' + cfg.region;
  const mem = zoneMem.get(key);
  const fresh = mem && mem.version === 1 && mem.region === cfg.region && (Date.now() - Number(mem.fetchedAt || 0)) < cfg.cacheTtlMs;
  if (!force && fresh) return mem;
  if (force && mem && mem.version === 1 && Date.now() - Number(mem.fetchedAt || 0) < 30000) return mem;
  if (!force) {
    try {
      const blob = JSON.parse(fs.readFileSync(zoneCacheFile(cfg), 'utf8'));
      if (blob && blob.version === 1 && blob.region === cfg.region && (Date.now() - Number(blob.fetchedAt || 0)) < cfg.cacheTtlMs) {
        zoneMem.set(key, blob);
        return blob;
      }
    } catch { /* cache miss */ }
  }
  if (zoneInFlight.has(key)) return zoneInFlight.get(key);
  const p = (async () => {
    const zones = await wclGet(cfg, '/v1/zones', {});
    const map = {};
    for (const z of (Array.isArray(zones) ? zones : [])) {
      if (!z) continue;
      for (const e of (Array.isArray(z.encounters) ? z.encounters : [])) {
        if (e && e.id !== undefined && map[String(e.id)] === undefined) map[String(e.id)] = Number(z.id);
      }
    }
    const blob = { version: 1, region: cfg.region, fetchedAt: Date.now(), map };
    zoneMem.set(key, blob);
    try {
      await fsp.mkdir(cfg.cacheDir, { recursive: true });
      await fsp.writeFile(zoneCacheFile(cfg), JSON.stringify(blob), 'utf8');
    } catch { /* cache is an optimisation */ }
    return blob;
  })().finally(() => { zoneInFlight.delete(key); });
  zoneInFlight.set(key, p);
  return p;
}

async function resolveZoneId(cfg, encounterId, force) {
  const blob = await fetchZoneMap(cfg, force);
  const id = Number(blob && blob.map && blob.map[String(encounterId)]);
  return Number.isFinite(id) && id > 0 ? id : null;
}

function pickReferenceRows(rows, count) {
  const n = rows.length;
  if (!n) return [];
  if (n <= count) return rows.slice();
  const idx = [];
  for (let i = 0; i < count; i++) idx.push(Math.round((i / Math.max(1, count - 1)) * (n - 1)));
  return [...new Set(idx)].map((i) => rows[i]);
}

/**
 * Pick evenly spaced public reference parses for both metrics and read each
 * reference character's real parse score. Only public rankings/parses/zones
 * are requested: no local log, player name or local damage number leaves DSH.
 */
async function sampleActualScores(cfg, encounterId, cls, groups, force) {
  const out = { dps: [], hps: [] };
  const tried = { dps: 0, hps: 0 };
  const warnings = [];
  let zoneId = null;
  try { zoneId = await resolveZoneId(cfg, encounterId, force); }
  catch (e) {
    if (e && e.kind === 'quota') throw e;
    zoneId = null;
  }
  if (!zoneId) {
    warnings.push(`${cls.zh}·无法确定 WCL 区域 ID，跳过实际分数映射`);
    return { dpsRefs: out.dps, hpsRefs: out.hps, tried, warnings };
  }
  const candidates = [];
  const seen = new Set();
  for (const g of groups) {
    if (g.metric !== 'dps' && g.metric !== 'hps') continue;
    const clean = (g.rows || []).filter((r) => r && r.name && r.serverName && r.regionName &&
      r.reportID && r.fightID !== undefined && r.fightID !== null && Number.isFinite(Number(r.total)) && Number(r.total) >= 0);
    for (const row of pickReferenceRows(clean, PARSE_SAMPLES_PER_SPEC)) {
      const key = g.metric + '|' + String(row.reportID) + '|' + String(row.fightID) + '|' + row.name;
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push({ metric: g.metric, spec: g.spec, row, value: Number(row.total) });
      tried[g.metric] += 1;
    }
  }
  let failed = 0; let unmatched = 0; let quotaError = null;
  await Promise.all(candidates.map(async (cand) => {
    const row = cand.row;
    try {
      const pathname = `/v1/parses/character/${encodeURIComponent(row.name)}/${encodeURIComponent(row.serverName)}/${encodeURIComponent(row.regionName)}`;
      const arr = await wclGet(cfg, pathname, { zone: zoneId, metric: cand.metric });
      if (!Array.isArray(arr)) { unmatched += 1; return; }
      const hit = arr.find((x) => x && String(x.reportID) === String(row.reportID) && Number(x.fightID) === Number(row.fightID));
      if (!hit) { unmatched += 1; return; }
      const score = Number(hit.percentile);
      if (!Number.isFinite(score)) { unmatched += 1; return; }
      out[cand.metric].push({ value: cand.value, score: Math.max(0, Math.min(100, score)), spec: cand.spec });
    } catch (e) {
      if (e && e.kind === 'quota') { if (!quotaError) quotaError = e; }
      else failed += 1;
    }
  }));
  if (quotaError) throw quotaError;
  for (const metric of ['dps', 'hps']) {
    out[metric].sort((a, b) => (a.value - b.value) || (a.score - b.score));
    if (tried[metric] > 0 && !out[metric].length) warnings.push(`${cls.zh}·${metric.toUpperCase()} 实际分数映射样本为 0/${tried[metric]}（该指标显示暂无）`);
  }
  if (failed || unmatched) warnings.push(`${cls.zh}·实际分数采样：失败 ${failed} 次、无匹配 ${unmatched} 次（已取到 DPS ${out.dps.length}/HPS ${out.hps.length} 个有效分数）`);
  return { dpsRefs: out.dps, hpsRefs: out.hps, tried, warnings };
}

/**
 * Nearest-reference mapping: return the real parse score of the closest public
 * reference value. `edge` flags values outside the sampled range ('below' means
 * the real score is below the lowest reference's score; 'above' means above the
 * highest reference's score). Ties at the same value average their real scores.
 */
export function matchWclScore(value, refs) {
  const arr = (Array.isArray(refs) ? refs : [])
    .map((r) => ({ value: Number(r && r.value), score: Number(r && r.score) }))
    .filter((r) => Number.isFinite(r.value) && Number.isFinite(r.score))
    .sort((a, b) => a.value - b.value);
  if (!arr.length) return { score: null, refValue: null, refScore: null, edge: null, matchedN: 0, sampleN: 0, distance: null };
  const v = Number(value);
  let best = arr[0]; let bestD = Math.abs(best.value - v); let ties = [best];
  for (let i = 1; i < arr.length; i++) {
    const d = Math.abs(arr[i].value - v);
    if (d < bestD) { best = arr[i]; bestD = d; ties = [arr[i]]; }
    else if (d === bestD) ties.push(arr[i]);
  }
  const round1 = (x) => Math.round(x * 10) / 10;
  const score = ties.reduce((sum, r) => sum + r.score, 0) / ties.length;
  const edge = v < arr[0].value ? 'below' : v > arr[arr.length - 1].value ? 'above' : null;
  return {
    score: round1(score), refValue: round1(best.value), refScore: round1(best.score), edge,
    matchedN: ties.length, sampleN: arr.length, distance: round1(bestD),
  };
}

async function buildClassPoolV1(cfg, encounterId, cls, force) {
  const dps = []; const hps = []; const seenDps = new Set(); const seenHps = new Set();
  const groups = []; const warnings = []; let firstFatal = null; let quotaFatal = null;
  const specTasks = [];
  for (const spec of cls.specs) {
    for (const metric of ['dps', 'hps']) {
      specTasks.push({ spec, metric });
    }
  }
  await Promise.all(specTasks.map(async ({ spec, metric }) => {
    try {
      const data = await wclGet(cfg, `/v1/rankings/encounter/${encounterId}`, { class: cls.id, spec, metric, region: cfg.region });
      const rows = Array.isArray(data && data.rankings) ? data.rankings : [];
      const target = metric === 'dps' ? dps : hps; const seen = metric === 'dps' ? seenDps : seenHps;
      for (const r of rows) {
        const total = Number(r && r.total);
        // WCL v1 rankings already return `total` as the metric value (DPS for metric=dps, HPS for metric=hps).
        if (Number.isFinite(total) && total >= 0) addUnique(target, seen, total);
      }
      groups.push({ spec, metric, rows });
      if (data && data.hasMorePages) warnings.push(`${cls.zh}·${spec}·${metric} 榜单超过 100 行，仅取前 100 个公开样本（近似样本有截断）`);
    } catch (e) {
      if (e && e.kind === 'quota') { if (!quotaFatal) quotaFatal = e; }
      else if (e && (e.kind === 'network' || e.kind === 'auth')) { if (!firstFatal) firstFatal = e; }
      else warnings.push(`${cls.zh}·专精${spec}·${metric}：${e && e.message ? e.message : e}`);
    }
  }));
  if (quotaFatal) throw quotaFatal;
  if (!dps.length && !hps.length) {
    throw firstFatal || new WclError('empty', `${cls.zh} 在 WCL 上没有可用公开样本`);
  }
  // Fetch actual parse scores for evenly spaced public reference rows of this class.
  // Runs alongside the DTPS report sampling below through the shared request limiter.
  const actualPromise = sampleActualScores(cfg, encounterId, cls, groups, force).catch((e) => ({ error: e }));
  // DTPS sampling from a few unique public reports (selected across specs and rank positions).
  const dtps = []; const seenDtps = new Set(); const dtpsCandidates = pickDtpsCandidates(groups, cfg.dtpsReports);
  let dtpsReportsDone = 0;
  const dtpsTasks = dtpsCandidates.map(async (cand) => {
    const code = encodeURIComponent(String(cand.reportID));
    try {
      const fightsData = await wclGet(cfg, `/v1/report/fights/${code}`, {});
      const fights = Array.isArray(fightsData && fightsData.fights) ? fightsData.fights : [];
      const fight = fights.find((f) => Number(f.id) === Number(cand.fightID));
      if (!fight) return;
      const start = Number(fight.start_time); const end = Number(fight.end_time);
      if (!(end > start)) return;
      const tbl = await wclGet(cfg, `/v1/report/tables/damage-taken/${code}`, { start, end });
      const totalTime = Number(tbl && tbl.totalTime) || (end - start);
      if (!(totalTime > 0)) return;
      const entries = Array.isArray(tbl && tbl.entries) ? tbl.entries : [];
      let added = 0;
      for (const e of entries) {
        if (!e) continue;
        if (!(e.type === cls.en || String(e.icon || '').startsWith(cls.en + '-'))) continue;
        const total = Number(e.total);
        if (Number.isFinite(total) && total > 0) { addUnique(dtps, seenDtps, total / (totalTime / 1000)); added += 1; }
      }
      if (added) dtpsReportsDone += 1;
    } catch (e) {
      if (e && (e.kind === 'network' || e.kind === 'auth')) { if (!firstFatal) firstFatal = e; }
      else warnings.push(`${cls.zh}·承伤样本 ${cand.reportID}：${e && e.message ? e.message : e}`);
    }
  });
  await Promise.all(dtpsTasks);
  const actual = await actualPromise;
  if (actual.error) throw actual.error;
  if (fatal && fatal.kind === 'quota' && Date.now() < Number(fatal.until || 0)) {
    const e = new WclError('quota', fatal.message, fatal.status); e.until = fatal.until; throw e;
  }
  if (!actual.dpsRefs.length && !actual.hpsRefs.length) {
    if (fatal) throw new WclError(fatal.kind, fatal.message, fatal.status);
    throw new WclError('score-empty', `${cls.zh} 实际分数参考样本不足（DPS ${actual.dpsRefs.length}/${actual.tried.dps} · HPS ${actual.hpsRefs.length}/${actual.tried.hps}）；本次结果未缓存，请稍后重试。`);
  }
  for (const w of actual.warnings) warnings.push(w);
  if (!dtps.length) warnings.push(`${cls.zh}·承伤公开样本不足（承伤列将显示 —；不影响输出/治疗估算）`);
  return {
    version: 3, encounterId, region: cfg.region, classId: cls.id, className: cls.zh, classEn: cls.en,
    fetchedAt: Date.now(),
    dps, hps, dtps,
    dpsRefs: actual.dpsRefs, hpsRefs: actual.hpsRefs,
    samples: {
      dps: dps.length, hps: hps.length,
      dtps: dtps.length, dtpsReports: dtpsReportsDone, dtpsReportsTried: dtpsCandidates.length,
      scoreDps: actual.dpsRefs.length, scoreHps: actual.hpsRefs.length,
      scoreTriedDps: actual.tried.dps, scoreTriedHps: actual.tried.hps,
    },
    warnings,
  };
}

/* ------------------------------ WCL V2 class pool ------------------------------ */

const V2_RANKINGS_QUERY = `query ($encounterId: Int!, $className: String!, $metric: CharacterRankingMetricType!, $region: String!) {
  worldData {
    encounter(id: $encounterId) {
      id
      name
      characterRankings(className: $className, metric: $metric, serverRegion: $region, page: 1)
    }
  }
}`;

const V2_CHARACTER_RANK_QUERY = `query ($name: String!, $serverSlug: String!, $serverRegion: String!, $encounterId: Int!, $metric: CharacterRankingMetricType!, $specName: String!) {
  rateLimitData { limitPerHour pointsSpentThisHour pointsResetIn }
  characterData {
    character(name: $name, serverSlug: $serverSlug, serverRegion: $serverRegion) {
      name
      encounterRankings(encounterID: $encounterId, metric: $metric, specName: $specName, byBracket: true)
    }
  }
}`;

const V2_REPORT_FIGHTS_QUERY = `query ($code: String!, $f: [Int!]) {
  reportData {
    report(code: $code) {
      fights(fightIDs: $f) { id encounterID startTime endTime kill name difficulty size }
    }
  }
}`;

const V2_REPORT_TABLE_QUERY = `query ($code: String!, $f: [Int!], $s: Float!, $e: Float!) {
  reportData {
    report(code: $code) {
      table(fightIDs: $f, startTime: $s, endTime: $e, dataType: DamageTaken)
    }
  }
}`;

function slugifyServer(name) {
  return String(name || '').trim().toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/** Flatten one V2 characterRankings row into the internal reference-row shape. */
function normalizeV2RankingRow(r, cls) {
  if (!r) return null;
  const report = r.report || {};
  const server = r.server || {};
  const total = Number(r.amount);
  if (!Number.isFinite(total) || total < 0) return null;
  return {
    name: r.name || '',
    className: r.class || cls.en,
    specName: r.spec || 'Any',
    total, amount: total,
    reportID: report.code || r.reportID || '',
    fightID: report.fightID !== undefined && report.fightID !== null ? report.fightID : r.fightID,
    reportStartTime: Number(report.startTime) || 0,
    serverName: server.name || r.serverName || '',
    serverSlug: r.serverSlug || '',
    regionName: server.region || r.regionName || '',
    difficulty: r.difficulty, bracketData: r.bracketData, faction: r.faction, size: r.size, duration: r.duration,
  };
}

/**
 * V2 actual parse scores: for each spec's evenly spaced public ranking rows, read
 * that character's encounterRankings and adopt rankPercent of the exact
 * report/fight that produced the public ranking row. No local values are sent.
 */
async function sampleActualScoresV2(cfg, encounterId, cls, groups) {
  const out = { dps: [], hps: [] };
  const tried = { dps: 0, hps: 0 };
  const warnings = [];
  const candidates = [];
  const seen = new Set();
  for (const g of groups) {
    if (g.metric !== 'dps' && g.metric !== 'hps') continue;
    const clean = (g.rows || []).filter((r) => r && r.name && r.serverName && r.reportID &&
      r.fightID !== undefined && r.fightID !== null && Number.isFinite(Number(r.total)) && Number(r.total) >= 0);
    for (const row of pickReferenceRows(clean, PARSE_SAMPLES_PER_SPEC)) {
      const key = g.metric + '|' + String(row.reportID) + '|' + String(row.fightID) + '|' + row.name;
      if (seen.has(key)) continue;
      seen.add(key);
      candidates.push({ metric: g.metric, spec: row.specName || g.spec || 'Any', row, value: Number(row.total) });
      tried[g.metric] += 1;
    }
  }
  let failed = 0; let unmatched = 0; let quotaError = null;
  await Promise.all(candidates.map(async (cand) => {
    const row = cand.row;
    try {
      const data = await wclGraphql(cfg, V2_CHARACTER_RANK_QUERY, {
        name: row.name,
        serverSlug: row.serverSlug || slugifyServer(row.serverName),
        serverRegion: row.regionName || cfg.region,
        encounterId, metric: cand.metric, specName: cand.spec,
      });
      const character = data && data.characterData && data.characterData.character;
      // `encounterRankings` is a JSON scalar: usually an object, but tolerate a JSON string.
      let rankings = character && character.encounterRankings;
      if (typeof rankings === 'string') { try { rankings = JSON.parse(rankings); } catch { rankings = null; } }
      const ranks = rankings && Array.isArray(rankings.ranks) ? rankings.ranks : null;
      if (!ranks) { unmatched += 1; return; }
      const hit = ranks.find((x) => x && x.report && String(x.report.code) === String(row.reportID) && Number(x.report.fightID) === Number(row.fightID));
      if (!hit) { unmatched += 1; return; }
      const score = Number(hit.rankPercent);
      if (!Number.isFinite(score)) { unmatched += 1; return; }
      out[cand.metric].push({ value: cand.value, score: Math.max(0, Math.min(100, score)), spec: cand.spec });
    } catch (e) {
      if (e && e.kind === 'quota') { if (!quotaError) quotaError = e; }
      else failed += 1;
    }
  }));
  if (quotaError) throw quotaError;
  for (const metric of ['dps', 'hps']) {
    out[metric].sort((a, b) => (a.value - b.value) || (a.score - b.score));
    if (tried[metric] > 0 && !out[metric].length) warnings.push(`${cls.zh}·${metric.toUpperCase()} 实际分数映射样本为 0/${tried[metric]}（该指标显示暂无）`);
  }
  if (failed || unmatched) warnings.push(`${cls.zh}·V2 实际分数采样：失败 ${failed} 次、无匹配 ${unmatched} 次（已取到 DPS ${out.dps.length}/HPS ${out.hps.length} 个有效分数）`);
  return { dpsRefs: out.dps, hpsRefs: out.hps, tried, warnings };
}

async function buildClassPoolV2(cfg, encounterId, cls, force) {
  const dps = []; const hps = []; const seenDps = new Set(); const seenHps = new Set();
  const groups = []; const warnings = []; let firstFatal = null; let quotaFatal = null;
  await Promise.all(['dps', 'hps'].map(async (metric) => {
    try {
      const data = await wclGraphql(cfg, V2_RANKINGS_QUERY, { encounterId, className: cls.en, metric, region: cfg.region });
      const encounter = data && data.worldData && data.worldData.encounter;
      if (!encounter) { warnings.push(`${cls.zh}·${metric.toUpperCase()} V2 榜单：WCL 未返回遭遇 #${encounterId}`); return; }
      let rankings = encounter.characterRankings;
      if (typeof rankings === 'string') { try { rankings = JSON.parse(rankings); } catch { rankings = null; } }
      const raw = Array.isArray(rankings) ? rankings : (rankings && Array.isArray(rankings.rankings) ? rankings.rankings : []);
      const target = metric === 'dps' ? dps : hps; const seen = metric === 'dps' ? seenDps : seenHps;
      const bySpec = new Map();
      for (const rawRow of raw) {
        const row = normalizeV2RankingRow(rawRow, cls);
        if (!row) continue;
        if (Number.isFinite(row.total) && row.total >= 0) addUnique(target, seen, row.total);
        const specName = row.specName || 'Any';
        if (!bySpec.has(specName)) bySpec.set(specName, []);
        bySpec.get(specName).push(row);
      }
      for (const [specName, srows] of bySpec) groups.push({ spec: specName, metric, rows: srows });
      if (rankings && typeof rankings === 'object' && rankings.hasMorePages) warnings.push(`${cls.zh}·${metric.toUpperCase()} V2 榜单超过 100 行，仅取前 100 个公开样本（近似样本有截断）`);
    } catch (e) {
      if (e && e.kind === 'quota') { if (!quotaFatal) quotaFatal = e; }
      else if (e && (e.kind === 'network' || e.kind === 'auth')) { if (!firstFatal) firstFatal = e; }
      else warnings.push(`${cls.zh}·${metric.toUpperCase()} V2 榜单：${e && e.message ? e.message : e}`);
    }
  }));
  if (quotaFatal) throw quotaFatal;
  if (!dps.length && !hps.length) {
    throw firstFatal || new WclError('empty', `${cls.zh} 在 WCL 上没有可用公开样本`);
  }
  const actualPromise = sampleActualScoresV2(cfg, encounterId, cls, groups).catch((e) => ({ error: e }));
  // DTPS sampling from a few unique public reports (selected across specs and rank positions).
  const dtps = []; const seenDtps = new Set(); const dtpsCandidates = pickDtpsCandidates(groups, cfg.dtpsReports);
  let dtpsReportsDone = 0;
  await Promise.all(dtpsCandidates.map(async (cand) => {
    try {
      const code = String(cand.reportID);
      const fdata = await wclGraphql(cfg, V2_REPORT_FIGHTS_QUERY, { code, f: [Number(cand.fightID)] });
      const report = fdata && fdata.reportData && fdata.reportData.report;
      const fights = Array.isArray(report && report.fights) ? report.fights : [];
      const fight = fights.find((f) => Number(f.id) === Number(cand.fightID));
      if (!fight) return;
      const start = Number(fight.startTime); const end = Number(fight.endTime);
      if (!(end > start)) return;
      const tdata = await wclGraphql(cfg, V2_REPORT_TABLE_QUERY, { code, f: [Number(cand.fightID)], s: start, e: end });
      const tReport = tdata && tdata.reportData && tdata.reportData.report;
      let tbl = tReport && tReport.table;
      if (typeof tbl === 'string') { try { tbl = JSON.parse(tbl); } catch { tbl = null; } }
      let payload = tbl && tbl.data !== undefined ? tbl.data : tbl;
      if (typeof payload === 'string') { try { payload = JSON.parse(payload); } catch { payload = null; } }
      if (!payload) return;
      const totalTime = Number(payload.totalTime) || (end - start);
      if (!(totalTime > 0)) return;
      const entries = Array.isArray(payload.entries) ? payload.entries : [];
      let added = 0;
      for (const e of entries) {
        if (!e) continue;
        if (!(e.type === cls.en || String(e.icon || '').startsWith(cls.en + '-'))) continue;
        const total = Number(e.total);
        if (Number.isFinite(total) && total > 0) { addUnique(dtps, seenDtps, total / (totalTime / 1000)); added += 1; }
      }
      if (added) dtpsReportsDone += 1;
    } catch (e) {
      if (e && e.kind === 'quota') { if (!quotaFatal) quotaFatal = e; }
      else if (e && (e.kind === 'network' || e.kind === 'auth')) { if (!firstFatal) firstFatal = e; }
      else warnings.push(`${cls.zh}·承伤样本 ${cand.reportID}：${e && e.message ? e.message : e}`);
    }
  }));
  const actual = await actualPromise;
  if (actual.error) throw actual.error;
  if (quotaFatal) throw quotaFatal;
  if (fatal && fatal.kind === 'quota' && Date.now() < Number(fatal.until || 0)) {
    const e = new WclError('quota', fatal.message, fatal.status); e.until = fatal.until; throw e;
  }
  if (!actual.dpsRefs.length && !actual.hpsRefs.length) {
    if (fatal) throw new WclError(fatal.kind, fatal.message, fatal.status);
    throw new WclError('score-empty', `${cls.zh} 实际分数参考样本不足（DPS ${actual.dpsRefs.length}/${actual.tried.dps} · HPS ${actual.hpsRefs.length}/${actual.tried.hps}）；本次结果未缓存，请稍后重试。`);
  }
  for (const w of actual.warnings) warnings.push(w);
  if (!dtps.length) warnings.push(`${cls.zh}·承伤公开样本不足（承伤列将显示 —；不影响输出/治疗估算）`);
  return {
    version: 4, apiVersion: 'v2', encounterId, region: cfg.region, classId: cls.id, className: cls.zh, classEn: cls.en,
    fetchedAt: Date.now(),
    dps, hps, dtps,
    dpsRefs: actual.dpsRefs, hpsRefs: actual.hpsRefs,
    samples: {
      dps: dps.length, hps: hps.length,
      dtps: dtps.length, dtpsReports: dtpsReportsDone, dtpsReportsTried: dtpsCandidates.length,
      scoreDps: actual.dpsRefs.length, scoreHps: actual.hpsRefs.length,
      scoreTriedDps: actual.tried.dps, scoreTriedHps: actual.tried.hps,
    },
    warnings,
  };
}

async function buildClassPool(cfg, encounterId, cls, force) {
  return apiVersionOf(cfg) === 'v2'
    ? buildClassPoolV2(cfg, encounterId, cls, force)
    : buildClassPoolV1(cfg, encounterId, cls, force);
}

async function estimateClass(cfg, encounterId, cls, force) {
  const cached = loadCached(cfg, encounterId, cls, force);
  if (cached) return cached;
  const key = cacheKey(cfg, encounterId, cls.id) + '|' + (force ? 'force' : 'normal') + '|' + Math.floor(Date.now() / 30000);
  if (!force && inFlight.has(key)) return inFlight.get(key);
  const p = buildClassPool(cfg, encounterId, cls, force).then(async (blob) => { await saveCache(cfg, encounterId, cls, blob); return blob; }).finally(() => { inFlight.delete(key); });
  inFlight.set(key, p);
  return p;
}

/* ===================== WCL V2 spec-curve estimation (v0.10) =====================
 * Flow for a V2 estimate:
 *   1. infer class + spec from the local player's own ability names (never sent);
 *   2. for each needed spec + primary metric, page through the GLOBAL public
 *      characterRankings leaderboard (all regions, no serverRegion filter);
 *   3. pick rank-spread leaderboard rows and read that exact report/fight's real
 *      rankPercent via character.encounterRankings(byBracket: true);
 *   4. cache the dense public value list + real anchors (amount -> rankPercent)
 *      locally and interpolate the local value on that curve;
 *   5. DTPS stays a separate class-level sample of public damage-taken tables.
 * Only fixed public queries are sent; local names, GUIDs, logs and values never leave.
 */
const SPEC_CURVE_VERSION = 2;
const SPEC_CURVE_REGION = 'GLOBAL'; // legacy dead-code fallback only; V2 curves use the configured/overridden region
const MIN_SPEC_ANCHORS = 2;
function specCurveRegion(cfg) { return normalizeOverrideRegion(cfg && cfg.region) || 'TW'; }

const V2_SPEC_RANKINGS_QUERY = `query ($encounterId: Int!, $className: String!, $specName: String!, $metric: CharacterRankingMetricType!, $page: Int!, $serverRegion: String) {
  rateLimitData { limitPerHour pointsSpentThisHour pointsResetIn }
  worldData {
    encounter(id: $encounterId) {
      id
      name
      characterRankings(className: $className, specName: $specName, metric: $metric, page: $page, serverRegion: $serverRegion)
    }
  }
}`;

const V2_CLASS_CANDIDATES_QUERY = `query ($encounterId: Int!, $className: String!, $metric: CharacterRankingMetricType!) {
  worldData {
    encounter(id: $encounterId) {
      id
      name
      characterRankings(className: $className, metric: $metric, page: 1)
    }
  }
}`;

const specMemCache = new Map();
const specInFlight = new Map();
const dtpsMemCache = new Map();
const dtpsInFlight = new Map();

function wclV2Tuning(cfg) {
  return {
    pages: Math.min(20, Math.max(1, Math.round(numberOr(cfg && cfg.rankMaxPages, 20)))),
    anchors: Math.min(16, Math.max(2, Math.round(numberOr(cfg && cfg.rankAnchors, 9)))),
  };
}

function specCurveFile(cfg, encounterId, cls, spec, metric) {
  return path.join(cfg.cacheDir, `spec-v${SPEC_CURVE_VERSION}-${encounterId}-${specCurveRegion(cfg)}-${cls.id}-${spec.key}-${metric}.json`);
}
function specCurveKey(cfg, encounterId, cls, spec, metric) {
  return `v${SPEC_CURVE_VERSION}curve|${cfg.v2Url || DEFAULT_V2_URL}|${specCurveRegion(cfg)}|${encounterId}|${cls.id}|${spec.key}|${metric}`;
}
function validSpecCurve(blob, cfg, encounterId, cls, spec, metric, ttlMs) {
  return !!blob && blob.version === SPEC_CURVE_VERSION && blob.apiVersion === 'v2' && blob.scoreMethod === 'wcl-spec-curve' &&
    blob.encounterId === encounterId && blob.region === specCurveRegion(cfg) &&
    blob.classId === cls.id && blob.specKey === spec.key && blob.specEn === spec.en && blob.metric === metric &&
    Array.isArray(blob.values) && blob.values.length > 0 &&
    Array.isArray(blob.anchors) && blob.anchors.length >= MIN_SPEC_ANCHORS &&
    blob.anchors.every((a) => a && Number.isFinite(Number(a.index)) && Number.isFinite(Number(a.value)) && Number.isFinite(Number(a.score))) &&
    (Date.now() - Number(blob.fetchedAt || 0)) < ttlMs;
}
function loadSpecCurve(cfg, encounterId, cls, spec, metric, force) {
  if (force) return null;
  const ttlMs = Math.max(60 * 1000, numberOr(cfg.referenceTtlMs, cfg.cacheTtlMs));
  const key = specCurveKey(cfg, encounterId, cls, spec, metric);
  const mem = specMemCache.get(key);
  if (validSpecCurve(mem, cfg, encounterId, cls, spec, metric, ttlMs)) return mem;
  if (mem) specMemCache.delete(key);
  try {
    const blob = JSON.parse(fs.readFileSync(specCurveFile(cfg, encounterId, cls, spec, metric), 'utf8'));
    if (validSpecCurve(blob, cfg, encounterId, cls, spec, metric, ttlMs)) { specMemCache.set(key, blob); return blob; }
  } catch { /* cache miss */ }
  return null;
}
async function saveSpecCurve(cfg, encounterId, cls, spec, metric, blob) {
  specMemCache.set(specCurveKey(cfg, encounterId, cls, spec, metric), blob);
  try {
    await fsp.mkdir(cfg.cacheDir, { recursive: true });
    const file = specCurveFile(cfg, encounterId, cls, spec, metric);
    const tmp = file + '.' + process.pid + '.' + Date.now() + '.tmp';
    await fsp.writeFile(tmp, JSON.stringify(blob), 'utf8');
    await fsp.rename(tmp, file);
  } catch { /* cache is an optimisation; ignore disk failures */ }
}

function dtpsCacheFile(cfg, encounterId, cls) {
  return path.join(cfg.cacheDir, `dtps-v1-${encounterId}-${SPEC_CURVE_REGION}-${cls.id}.json`);
}
function dtpsCacheKey(cfg, encounterId, cls) {
  return `v2dtps|${cfg.v2Url || DEFAULT_V2_URL}|${SPEC_CURVE_REGION}|${encounterId}|${cls.id}`;
}
function validDtpsBlob(blob, cfg, encounterId, cls, ttlMs) {
  return !!blob && blob.version === 1 && blob.apiVersion === 'v2' && blob.region === SPEC_CURVE_REGION &&
    blob.encounterId === encounterId && blob.classId === cls.id &&
    Array.isArray(blob.dtps) && blob.dtps.every((x) => Number.isFinite(Number(x)) && Number(x) >= 0) &&
    (Date.now() - Number(blob.fetchedAt || 0)) < ttlMs;
}
function loadDtpsCache(cfg, encounterId, cls, force) {
  if (force) return null;
  const key = dtpsCacheKey(cfg, encounterId, cls);
  const mem = dtpsMemCache.get(key);
  if (validDtpsBlob(mem, cfg, encounterId, cls, cfg.cacheTtlMs)) return mem;
  if (mem) dtpsMemCache.delete(key);
  try {
    const blob = JSON.parse(fs.readFileSync(dtpsCacheFile(cfg, encounterId, cls), 'utf8'));
    if (validDtpsBlob(blob, cfg, encounterId, cls, cfg.cacheTtlMs)) { dtpsMemCache.set(key, blob); return blob; }
  } catch { /* cache miss */ }
  return null;
}
async function saveDtpsCache(cfg, encounterId, cls, blob) {
  dtpsMemCache.set(dtpsCacheKey(cfg, encounterId, cls), blob);
  try {
    await fsp.mkdir(cfg.cacheDir, { recursive: true });
    const file = dtpsCacheFile(cfg, encounterId, cls);
    const tmp = file + '.' + process.pid + '.' + Date.now() + '.tmp';
    await fsp.writeFile(tmp, JSON.stringify(blob), 'utf8');
    await fsp.rename(tmp, file);
  } catch { /* cache is an optimisation; ignore disk failures */ }
}

function parseRankingsScalar(value) {
  let rankings = value;
  if (typeof rankings === 'string') { try { rankings = JSON.parse(rankings); } catch { rankings = null; } }
  if (Array.isArray(rankings)) return { rows: rankings, hasMorePages: false, isObject: false };
  if (rankings && typeof rankings === 'object') {
    return {
      rows: Array.isArray(rankings.rankings) ? rankings.rankings : [],
      hasMorePages: !!rankings.hasMorePages,
      isObject: true,
    };
  }
  return { rows: [], hasMorePages: false, isObject: false };
}

function isAnchorCandidateRow(r) {
  return !!(r && r.name && (r.serverSlug || r.serverName) && r.reportID &&
    r.fightID !== undefined && r.fightID !== null && Number.isFinite(Number(r.total)) && Number(r.total) >= 0);
}

/**
 * Local lookup on the cached spec distribution curve.
 * The dense leaderboard value list locates the local value's fractional rank
 * position; real rankPercent anchor points calibrate position -> score.
 * Pure function exported for tests. Does not mutate the curve.
 */
export function matchWclSpecCurve(value, curve) {
  const values = ((curve && curve.values) || []).map(Number).filter((x) => Number.isFinite(x) && x >= 0).sort((a, b) => b - a);
  const anchors = ((curve && curve.anchors) || []).map((a) => ({ index: Number(a.index), value: Number(a.value), score: Number(a.score) }))
    .filter((a) => Number.isFinite(a.index) && Number.isFinite(a.value) && Number.isFinite(a.score))
    .sort((a, b) => a.index - b.index || b.value - a.value);
  if (values.length === 0 || anchors.length < MIN_SPEC_ANCHORS) return { score: null, edge: null, rankIndex: null };
  const v = Number(value);
  if (!Number.isFinite(v)) return { score: null, edge: null, rankIndex: null };
  const top = anchors[0]; const bottom = anchors[anchors.length - 1];
  const rounded = (x) => Math.round(Math.max(0, Math.min(100, x)) * 10) / 10;
  // Only an actually anchored top row can bound values above the sampled range.
  // Below the lowest valid anchor we give a clearly approximate, proportional
  // estimate instead: origin (0 DPS/HPS -> 0 分) to the lowest real anchor.
  // It is NOT a lower/upper bound and must never be rendered as ≤ / ≥.
  if (v > top.value) {
    if (top.index === 0) return { score: rounded(top.score), edge: 'above', rankIndex: 0 };
    return { score: null, edge: 'above-range', rankIndex: 0 };
  }
  if (v < bottom.value) {
    // Extrapolate only for a valid positive anchor value. With fewer than two
    // anchors we already returned null above; this guard also avoids /0.
    if (Number.isFinite(bottom.value) && bottom.value > 0 && Number.isFinite(bottom.score)) {
      const estimated = bottom.score * (Math.max(0, v) / bottom.value);
      return {
        score: rounded(estimated), edge: 'below-est', rankIndex: bottom.index,
        estimateAnchorValue: bottom.value, estimateAnchorScore: bottom.score,
      };
    }
    return { score: null, edge: 'below-range', rankIndex: values.length - 1 };
  }
  if (v === top.value) return { score: rounded(top.score), edge: null, rankIndex: top.index };
  if (v === bottom.value) return { score: rounded(bottom.score), edge: null, rankIndex: bottom.index };
  // Fractional position in the dense descending distribution (0 = top row).
  let j = 0;
  while (j < values.length && values[j] > v) j += 1;
  let idx;
  if (j < values.length && values[j] === v) idx = j;
  else if (j === 0) idx = 0;
  else if (j >= values.length) idx = values.length - 1;
  else {
    const hi = values[j - 1]; const lo = values[j];
    idx = (j - 1) + (hi > lo ? (hi - v) / (hi - lo) : 0);
  }
  if (idx < top.index) return { score: null, edge: 'above-range', rankIndex: Math.round(idx * 1000) / 1000 };
  if (idx > bottom.index) return { score: null, edge: 'below-range', rankIndex: Math.round(idx * 1000) / 1000 };
  // Piecewise-linear interpolation between surrounding real anchors by position.
  let a = top; let b = anchors[1];
  if (idx === bottom.index) { a = anchors[anchors.length - 2]; b = bottom; }
  else {
    for (let i = 0; i < anchors.length - 1; i++) {
      if (idx >= anchors[i].index && idx <= anchors[i + 1].index) { a = anchors[i]; b = anchors[i + 1]; break; }
    }
  }
  let score;
  if (b.index === a.index) score = (a.score + b.score) / 2;
  else score = a.score + (b.score - a.score) * ((idx - a.index) / (b.index - a.index));
  return { score: rounded(score), edge: null, rankIndex: Math.round(idx * 1000) / 1000 };
}

async function fetchAnchorScoreV2(cfg, encounterId, cls, spec, metric, row) {
  const data = await wclGraphql(cfg, V2_CHARACTER_RANK_QUERY, {
    name: row.name,
    serverSlug: row.serverSlug || slugifyServer(row.serverName),
    serverRegion: row.regionName || cfg.region,
    encounterId, metric, specName: spec.en,
  });
  const character = data && data.characterData && data.characterData.character;
  let rankings = character && character.encounterRankings;
  if (typeof rankings === 'string') { try { rankings = JSON.parse(rankings); } catch { rankings = null; } }
  const ranks = rankings && Array.isArray(rankings.ranks) ? rankings.ranks : null;
  if (!ranks) return null;
  const hit = ranks.find((x) => x && x.report && String(x.report.code) === String(row.reportID) && Number(x.report.fightID) === Number(row.fightID));
  if (!hit) return null;
  const score = Number(hit.rankPercent);
  if (!Number.isFinite(score)) return null;
  return Math.max(0, Math.min(100, score));
}

function curveCoversValue(curve, lowestLocal, maxPages) {
  if (lowestLocal === undefined || lowestLocal === null || !Number.isFinite(Number(lowestLocal))) return true;
  const s = (curve && curve.samples) || {};
  if (Number(s.bottomValue) <= Number(lowestLocal)) return true;
  if (!s.hasMorePages) return true;
  if (Number(s.pages || 0) >= maxPages) return true;
  return false;
}

async function buildSpecCurveV2(cfg, encounterId, cls, spec, metric, opts = {}) {
  const tuning = wclV2Tuning(cfg);
  const maxPages = Math.min(tuning.pages, Math.max(1, Math.round(numberOr(opts.maxPages, tuning.pages))));
  const wantedAnchors = Math.min(tuning.anchors, Math.max(MIN_SPEC_ANCHORS, Math.round(numberOr(opts.anchors, tuning.anchors))));
  const lowestLocal = opts.lowestLocal === undefined || opts.lowestLocal === null ? null : Number(opts.lowestLocal);
  const rows = []; const warnings = [];
  let pagesFetched = 0; let hasMorePages = false;
  let reachedTarget = false;
  for (let page = 1; page <= maxPages; page++) {
    const region = specCurveRegion(cfg);
    const data = await wclGraphql(cfg, V2_SPEC_RANKINGS_QUERY, { encounterId, className: cls.en, specName: spec.en, metric, page, serverRegion: region === 'GLOBAL' ? null : region });
    const encounter = data && data.worldData && data.worldData.encounter;
    if (!encounter) throw new WclError('empty', `WCL 未返回遭遇 #${encounterId}`);
    const parsed = parseRankingsScalar(encounter.characterRankings);
    pagesFetched += 1;
    for (const rawRow of parsed.rows) {
      const row = normalizeV2RankingRow(rawRow, cls);
      if (row) rows.push(row);
    }
    hasMorePages = parsed.isObject ? parsed.hasMorePages : (parsed.rows.length > 0 && page < maxPages);
    if (!parsed.rows.length || !hasMorePages) break;
    // Adaptive depth: stop as soon as the fetched tail already reaches the
    // lowest local value that will be looked up against this curve.
    const pageMin = rows.reduce((m, r) => Math.min(m, r.total), Infinity);
    if (lowestLocal !== null && Number.isFinite(pageMin) && pageMin <= lowestLocal) { reachedTarget = true; break; }
  }
  if (!rows.length) throw new WclError('score-empty', `${cls.zh}·${spec.zh}·${metric.toUpperCase()} 在全站公开榜上没有可用样本`);
  rows.sort((a, b) => b.total - a.total);
  const values = rows.map((r) => r.total);
  const n = rows.length;
  // Rank-spread anchor targets over the WORST fetched rows; snap to the nearest anchorable row.
  const wanted = Math.min(wantedAnchors, n);
  const used = new Set(); const picks = [];
  for (let i = 0; i < wanted; i++) {
    const target = wanted === 1 ? 0 : Math.round((i / (wanted - 1)) * (n - 1));
    let found = -1;
    for (let d = 0; d < n && found < 0; d++) {
      for (const cand of [target - d, target + d]) {
        if (cand >= 0 && cand < n && !used.has(cand) && isAnchorCandidateRow(rows[cand])) { found = cand; break; }
      }
    }
    if (found >= 0) { used.add(found); picks.push({ index: found, row: rows[found] }); }
  }
  if (picks.length < MIN_SPEC_ANCHORS) {
    throw new WclError('score-empty', `${cls.zh}·${spec.zh}·${metric.toUpperCase()} 可回查真实分数的公开行不足（${picks.length}/${wanted}）；本次结果未缓存。`);
  }
  const anchors = []; let failed = 0; let unmatched = 0; let quotaErr = null; let fatalErr = null;
  await Promise.all(picks.map(async (pick) => {
    try {
      const score = await fetchAnchorScoreV2(cfg, encounterId, cls, spec, metric, pick.row);
      if (score === null) { unmatched += 1; return; }
      anchors.push({ index: pick.index, value: pick.row.total, score });
    } catch (e) {
      if (e && e.kind === 'quota') { if (!quotaErr) quotaErr = e; }
      else {
        failed += 1;
        if (fatalErr === null && e && (e.kind === 'network' || e.kind === 'auth')) fatalErr = e;
      }
    }
  }));
  if (quotaErr) throw quotaErr;
  anchors.sort((a, b) => a.index - b.index);
  if (anchors.length < MIN_SPEC_ANCHORS) {
    if (fatalErr) throw fatalErr;
    throw new WclError('score-empty', `${cls.zh}·${spec.zh}·${metric.toUpperCase()} 真实分数锚点不足（有效 ${anchors.length}/${picks.length}，无匹配 ${unmatched}）；本次结果未缓存，请稍后重试。`);
  }
  if (anchors.length < picks.length) {
    warnings.push(`${cls.zh}·${spec.zh}·${metric.toUpperCase()} 真实分数锚点仅取到 ${anchors.length}/${picks.length}（抓取失败 ${failed}、无匹配 ${unmatched}；已用有效锚点标定）`);
  }
  const samples = {
    pages: pagesFetched, rows: n, anchors: anchors.length, anchorsTried: picks.length,
    anchorsWanted: wanted, hasMorePages, pagesCapped: !!(hasMorePages && pagesFetched >= maxPages), reachedTarget,
    topValue: values[0], bottomValue: values[n - 1],
    topScore: anchors[0].score, bottomScore: anchors[anchors.length - 1].score,
  };
  return {
    version: SPEC_CURVE_VERSION, apiVersion: 'v2', scoreMethod: 'wcl-spec-curve',
    encounterId, region: specCurveRegion(cfg), classId: cls.id, className: cls.zh, classEn: cls.en,
    specKey: spec.key, specZh: spec.zh, specEn: spec.en, metric,
    fetchedAt: Date.now(), values, anchors, samples, warnings,
  };
}

async function estimateSpecCurve(cfg, encounterId, cls, spec, metric, force, opts = {}) {
  const tuning = wclV2Tuning(cfg);
  const maxPages = Math.min(tuning.pages, Math.max(1, Math.round(numberOr(opts.maxPages, tuning.pages))));
  const cached = loadSpecCurve(cfg, encounterId, cls, spec, metric, force);
  if (cached && curveCoversValue(cached, opts.lowestLocal, maxPages)) return cached;
  const key = specCurveKey(cfg, encounterId, cls, spec, metric);
  if (specInFlight.has(key)) return specInFlight.get(key);
  const p = buildSpecCurveV2(cfg, encounterId, cls, spec, metric, opts)
    .then(async (blob) => { await saveSpecCurve(cfg, encounterId, cls, spec, metric, blob); return blob; })
    .finally(() => { specInFlight.delete(key); });
  specInFlight.set(key, p);
  return p;
}

async function buildDtpsV2(cfg, encounterId, cls) {
  const warnings = []; let quotaErr = null; let fatalErr = null;
  const data = await wclGraphql(cfg, V2_CLASS_CANDIDATES_QUERY, { encounterId, className: cls.en, metric: 'dps' });
  const encounter = data && data.worldData && data.worldData.encounter;
  if (!encounter) throw new WclError('empty', `WCL 未返回遭遇 #${encounterId}`);
  const parsed = parseRankingsScalar(encounter.characterRankings);
  const rows = parsed.rows.map((r) => normalizeV2RankingRow(r, cls)).filter(Boolean);
  const groups = [{ spec: 'Any', metric: 'dps', rows }];
  const dtps = []; const seenDtps = new Set();
  const dtpsCandidates = pickDtpsCandidates(groups, cfg.dtpsReports);
  let dtpsReportsDone = 0;
  await Promise.all(dtpsCandidates.map(async (cand) => {
    try {
      const code = String(cand.reportID);
      const fdata = await wclGraphql(cfg, V2_REPORT_FIGHTS_QUERY, { code, f: [Number(cand.fightID)] });
      const report = fdata && fdata.reportData && fdata.reportData.report;
      const fights = Array.isArray(report && report.fights) ? report.fights : [];
      const fight = fights.find((f) => Number(f.id) === Number(cand.fightID));
      if (!fight) return;
      const start = Number(fight.startTime); const end = Number(fight.endTime);
      if (!(end > start)) return;
      const tdata = await wclGraphql(cfg, V2_REPORT_TABLE_QUERY, { code, f: [Number(cand.fightID)], s: start, e: end });
      const tReport = tdata && tdata.reportData && tdata.reportData.report;
      let tbl = tReport && tReport.table;
      if (typeof tbl === 'string') { try { tbl = JSON.parse(tbl); } catch { tbl = null; } }
      let payload = tbl && tbl.data !== undefined ? tbl.data : tbl;
      if (typeof payload === 'string') { try { payload = JSON.parse(payload); } catch { payload = null; } }
      if (!payload) return;
      const totalTime = Number(payload.totalTime) || (end - start);
      if (!(totalTime > 0)) return;
      const entries = Array.isArray(payload.entries) ? payload.entries : [];
      let added = 0;
      for (const e of entries) {
        if (!e) continue;
        if (!(e.type === cls.en || String(e.icon || '').startsWith(cls.en + '-'))) continue;
        const total = Number(e.total);
        if (Number.isFinite(total) && total > 0) { addUnique(dtps, seenDtps, total / (totalTime / 1000)); added += 1; }
      }
      if (added) dtpsReportsDone += 1;
    } catch (e) {
      if (e && e.kind === 'quota') { if (!quotaErr) quotaErr = e; }
      else {
        if (fatalErr === null && e && (e.kind === 'network' || e.kind === 'auth')) fatalErr = e;
        warnings.push(`${cls.zh}·承伤样本 ${cand.reportID}：${briefError(e)}`);
      }
    }
  }));
  if (quotaErr) throw quotaErr;
  if (!dtps.length) {
    if (fatalErr) throw fatalErr;
    warnings.push(`${cls.zh}·承伤公开样本不足（承伤列将显示 —；不影响输出/治疗估算）`);
  }
  return {
    version: 1, apiVersion: 'v2', scoreMethod: 'wcl-spec-curve', encounterId, region: SPEC_CURVE_REGION,
    classId: cls.id, className: cls.zh, classEn: cls.en, fetchedAt: Date.now(),
    dtps,
    samples: { dtps: dtps.length, dtpsReports: dtpsReportsDone, dtpsReportsTried: dtpsCandidates.length },
    warnings,
  };
}

async function estimateDtpsV2(cfg, encounterId, cls, force) {
  const cached = loadDtpsCache(cfg, encounterId, cls, force);
  if (cached) return cached;
  const key = dtpsCacheKey(cfg, encounterId, cls) + '|' + (force ? 'force' : 'normal');
  if (dtpsInFlight.has(key)) return dtpsInFlight.get(key);
  const p = buildDtpsV2(cfg, encounterId, cls)
    .then(async (blob) => { await saveDtpsCache(cfg, encounterId, cls, blob); return blob; })
    .finally(() => { dtpsInFlight.delete(key); });
  dtpsInFlight.set(key, p);
  return p;
}

// Kept for reference/tests of the pre-0.11 per-fight matcher. v0.11 routes all
// V2 requests through the log-level job pipeline below instead.
async function estimateWclV2SingleFightLegacy(opts, baseIn) {
  const cfg = opts.config; const seg = opts.seg; const rows = opts.rows || [];
  const encounterId = Number(opts.encounterId);
  const base = { ...baseIn, region: specCurveRegion(cfg), referenceRegion: specCurveRegion(cfg), scoreMethod: 'wcl-spec-curve' };
  const force = !!opts.force;
  const logFile = typeof opts.logFile === 'string' && opts.logFile.trim() ? opts.logFile.trim() : '';
  const fightKey = logFile ? matchFightKey(seg, encounterId) : '';
  const storedPrior = logFile ? readSnapshot(cfg, logFile, fightKey) : null;
  // Only usable curve snapshots are reusable.  A snapshot whose curve lookups
  // all failed (e.g. saved while WCL was out of database points) is a degraded
  // artifact, not a frozen result: ignore it so the next read can retry instead
  // of showing an all-"暂无" page forever.  The old ranking-percentile fallback
  // snapshots (0.9.x) are deliberately not reused either: every fight page now
  // uses the same curve format as the last boss kill.
  const hasScoredRow = (r) => !!(r && ((r.dps && typeof r.dps.score === 'number') || (r.hps && typeof r.hps.score === 'number')));
  const isCurveSnapshot = (entry) => {
    if (!(entry && entry.result && entry.result.apiVersion === 'v2'
      && entry.result.scoreMethod === 'wcl-spec-curve' && Array.isArray(entry.result.rows))) return false;
    const curveErrCount = entry.result.curveErrors ? Object.keys(entry.result.curveErrors).length : 0;
    return curveErrCount === 0 || entry.result.rows.some(hasScoredRow);
  };
  const priorEntry = isCurveSnapshot(storedPrior) ? storedPrior : null;
  if (!force && priorEntry) return withSnapshot(priorEntry.result, priorEntry, { fromSnapshot: true });
  const keepPriorOnFailure = (reason) => priorEntry
    ? withSnapshot(priorEntry.result, priorEntry, { fromSnapshot: true, refreshFailed: true, refreshError: reason || 'WCL 公共数据暂时不可用' })
    : null;
  const localProfiles = inferProfiles(seg, rows, loadSpecOverrides(cfg));
  const canonical = opts.canonicalProfiles;
  const profileMap = canonical instanceof Map ? canonical
    : (canonical && typeof canonical === 'object' ? new Map(Object.entries(canonical)) : null);
  const profiles = localProfiles.map((p) => {
    const c = profileMap && profileMap.get(p.guid);
    return c && c.guid === p.guid ? { ...p, ...c } : p;
  });
  const activeClassIds = [...new Set(profiles.map((p) => p.classId).filter(Boolean))];
  if (!activeClassIds.length) {
    return { ...base, available: false, reasonCode: 'no-class', reason: '未能从技能特征识别出任何职业，无法选择专精参考曲线。' };
  }
  if (!(cfg.clientId && cfg.clientSecret)) {
    const reason = '未配置 WCL V2 OAuth 凭证（wcl-api.json 的 clientId/clientSecret），暂时无法读取 WCL 公开参考数据与真实分数锚点。';
    const kept = keepPriorOnFailure('未配置 WCL V2 OAuth 凭证');
    return kept || { ...base, available: false, reasonCode: 'no-key', reason };
  }
  if (force) fatal = null;
  const tuning = wclV2Tuning(cfg);
  // A manual "重新匹配" always rebuilds the frozen snapshot, but it should not
  // throw away fresh endpoint caches.  Missing or expired curves/anchors/DTPS
  // are still fetched (and failed ones were never cached), so a refresh after
  // a quota error resumes cheaply instead of re-spending points on every piece.
  const endpointForce = false;

  // Only specs with a confident local fingerprint and a scored role need a curve.
  const needed = []; const needSeen = new Set();
  for (const prof of profiles) {
    if (!prof.classId || !prof.specKey || (prof.specConfidence !== 'high' && prof.specConfidence !== 'medium')) continue;
    const metric = prof.specRole === 'dps' ? 'dps' : prof.specRole === 'heal' ? 'hps' : null;
    if (!metric) continue;
    const k = `${prof.classId}|${prof.specKey}|${metric}`;
    if (needSeen.has(k)) continue;
    needSeen.add(k);
    const cls = CLASS_BY_ID.get(prof.classId);
    const spec = (WCL_SPEC_DEFS[prof.classId] || []).find((s) => s.key === prof.specKey);
    if (cls && spec) needed.push({ k, cls, spec, metric });
  }
  const [settledCurves, settledDtps] = await Promise.all([
    Promise.all(needed.map(async (need) => {
      try { return { need, blob: await estimateSpecCurve(cfg, encounterId, need.cls, need.spec, need.metric, endpointForce) }; }
      catch (e) { return { need, error: e }; }
    })),
    Promise.all(activeClassIds.map(async (classId) => {
      const cls = CLASS_BY_ID.get(classId);
      try { return { cls, blob: await estimateDtpsV2(cfg, encounterId, cls, endpointForce) }; }
      catch (e) { return { cls, error: e }; }
    })),
  ]);

  const curveByKey = new Map(); const dtpsByClass = new Map(); const curveErrors = {}; const classErrors = {};
  const warnings = []; const classSummaries = activeClassIds.map((classId) => {
    const cls = CLASS_BY_ID.get(classId);
    return { classId, className: cls.zh, classEn: cls.en, dtpsN: 0, dtpsReports: 0, specs: [], warnings: [] };
  });
  const summaryByClass = new Map(classSummaries.map((s) => [s.classId, s]));
  for (const res of settledCurves) {
    const { need } = res; const summary = summaryByClass.get(need.cls.id);
    if (res.blob) {
      const b = res.blob;
      curveByKey.set(need.k, b);
      summary.specs.push({
        specKey: b.specKey, specZh: b.specZh, specEn: b.specEn, metric: need.metric,
        pages: b.samples.pages, rows: b.samples.rows, anchors: b.samples.anchors, anchorsTried: b.samples.anchorsTried,
        hasMorePages: !!b.samples.hasMorePages, topScore: b.samples.topScore, bottomScore: b.samples.bottomScore,
      });
      for (const w of (b.warnings || [])) { summary.warnings.push(w); warnings.push(w); }
    } else {
      const msg = briefError(res.error);
      curveErrors[need.k] = msg;
      summary.specs.push({ specKey: need.spec.key, specZh: need.spec.zh, specEn: need.spec.en, metric: need.metric, error: msg });
      warnings.push(`${need.cls.zh}·${need.spec.zh}·${need.metric.toUpperCase()} 参考曲线获取失败：${msg}`);
    }
  }
  for (const res of settledDtps) {
    const cls = res.cls; const summary = summaryByClass.get(cls.id);
    if (res.blob) {
      dtpsByClass.set(cls.id, res.blob);
      summary.dtpsN = res.blob.dtps.length;
      summary.dtpsReports = (res.blob.samples && res.blob.samples.dtpsReports) || 0;
      for (const w of (res.blob.warnings || [])) { summary.warnings.push(w); warnings.push(w); }
    } else {
      const msg = briefError(res.error);
      classErrors[cls.id] = msg;
      warnings.push(`${cls.zh} 承伤参考获取失败：${msg}`);
    }
  }
  const uniqWarnings = [...new Set(warnings)];
  // If every needed spec curve failed, this is not a usable curve snapshot even
  // when the DTPS report samples happened to succeed.  Never save such a
  // degraded result over a good frozen snapshot; return a curve-style
  // unavailable state (identical page format) so a later retry can recover.
  const allCurvesFailed = needed.length > 0 && curveByKey.size === 0;
  if (allCurvesFailed || (!curveByKey.size && !dtpsByClass.size)) {
    const allErrors = [...settledCurves.filter((r) => r.error).map((r) => r.error), ...settledDtps.filter((r) => r.error).map((r) => r.error)];
    const pick = (kind) => allErrors.find((e) => e && e.kind === kind);
    const err = pick('quota') || pick('auth') || pick('score-empty') || allErrors.find((e) => e && e.kind === 'network') || allErrors[0];
    let reasonCode = 'unavailable'; let reason;
    if (err && err.kind === 'quota') { reasonCode = 'quota'; reason = err.message || 'WCL 数据库点数配额已用完，请稍后再刷新参考数据。'; }
    else if (err && err.kind === 'auth') { reasonCode = 'auth'; reason = 'WCL V2 OAuth 凭证无效或已失效，无法读取公开参考曲线。'; }
    else if (err && err.kind === 'score-empty') reason = err.message || '真实分数锚点不足，暂时无法建立专精曲线。';
    else reason = 'WCL 暂时不可用：' + briefError(err);
    const kept = keepPriorOnFailure(reason);
    if (kept) return kept;
    return { ...base, available: false, reasonCode, reason };
  }

  const metricCell = (prof, row, metric) => {
    const v = Math.round((Number(row[metric]) || 0) * 10) / 10;
    const empty = (reason, extra = {}) => ({ value: v, score: null, edge: null, sampleN: 0, scoreSampleN: 0, notScored: true, notScoredReason: reason, ...extra });
    if (!prof.classId) return empty('class-unknown');
    if (!prof.specKey || (prof.specConfidence !== 'high' && prof.specConfidence !== 'medium')) return empty('spec-unknown');
    if (prof.specRole === 'tank') return empty('tank');
    const primary = prof.specRole === 'heal' ? 'hps' : 'dps';
    if (metric !== primary) return empty(metric === 'hps' ? 'dps-spec-nonprimary' : 'heal-spec-nonprimary');
    const key = `${prof.classId}|${prof.specKey}|${metric}`;
    const blob = curveByKey.get(key);
    if (!blob) return { value: v, score: null, edge: null, sampleN: 0, scoreSampleN: 0, notScored: false, curveMissing: true, note: '专精参考曲线获取失败：' + (curveErrors[key] || '原因未知') };
    const mapped = matchWclSpecCurve(v, blob);
    if (mapped.score === null) return { value: v, score: null, edge: null, sampleN: blob.values.length, scoreSampleN: blob.anchors.length, notScored: false, note: '本地数值无法在该专精曲线上定位' };
    return {
      value: v, score: mapped.score, edge: mapped.edge, sampleN: blob.values.length, scoreSampleN: blob.anchors.length,
      curve: {
        pages: blob.samples.pages, rows: blob.samples.rows, anchors: blob.samples.anchors, anchorsTried: blob.samples.anchorsTried,
        anchorsWanted: blob.samples.anchorsWanted, pagesCapped: !!blob.samples.hasMorePages,
        topValue: blob.samples.topValue, bottomValue: blob.samples.bottomValue,
        topScore: blob.samples.topScore, bottomScore: blob.samples.bottomScore, rankIndex: mapped.rankIndex,
      },
    };
  };
  const outRows = profiles.map((prof) => {
    const row = rows.find((r) => r.guid === prof.guid) || {};
    const dps = metricCell(prof, row, 'dps'); const hps = metricCell(prof, row, 'hps');
    const dtpsBlob = prof.classId ? dtpsByClass.get(prof.classId) || null : null;
    const dtpsSampleN = dtpsBlob ? dtpsBlob.dtps.length : 0;
    const dtpsLowPct = dtpsSampleN ? percentileRank(Number(row.dtps) || 0, dtpsBlob.dtps, true) : null;
    let note = '';
    if (!prof.classId) note = '未能从技能特征识别职业，未匹配 WCL 分数。';
    else if (!prof.specKey || (prof.specConfidence !== 'high' && prof.specConfidence !== 'medium')) {
      note = `专精待确认${prof.specGuessZh ? '（技能倾向：' + prof.specGuessZh + '，证据不足）' : ''}：仅识别为${prof.className}，未给出输出/治疗分。`;
    } else if (prof.specOverride) {
      note = `专精已按本地人工校正为${prof.specZh}（仅本地生效，不上传 WCL）；评分按该专精主指标${prof.specRole === 'tank' ? '，坦克不评输出/治疗分' : ''}。`;
    }
    return {
      guid: prof.guid, name: prof.name,
      classId: prof.classId, className: prof.className, classEn: prof.classEn,
      confidence: prof.confidence, confidenceScore: prof.confidenceScore, evidence: prof.evidence, runnerUp: prof.runnerUp,
      specKey: prof.specKey, specZh: prof.specZh, specEn: prof.specEn, specRole: prof.specRole,
      specConfidence: prof.specConfidence, specScore: prof.specScore, specMargin: prof.specMargin,
      specStrongHits: prof.specStrongHits, specWeakHits: prof.specWeakHits, specEvidence: prof.specEvidence, specGuessZh: prof.specGuessZh,
      specSource: prof.specSource || 'fingerprint', specOverride: !!prof.specOverride,
      dps, hps,
      dtps: { value: Math.round((Number(row.dtps) || 0) * 10) / 10, lowPercent: dtpsLowPct, sampleN: dtpsSampleN },
      note,
    };
  });
  const blobs = [...curveByKey.values(), ...dtpsByClass.values()];
  const success = {
    ...base, available: true,
    source: `WCL Forever GraphQL V2 ${specCurveRegion(cfg)} 区公开榜（OAuth；rankPercent 锚点为 WCL 全球 parse 百分位口径）· 按本地技能构成推断专精（以最后一场成功击杀为统一档案，支持本地人工校正）→ 仅评本职指标（输出专精 DPS / 治疗专精 HPS / 坦克不评）→ 每专精按需自适应抓取 ${specCurveRegion(cfg)} 区榜（每页最多 100 行，最多 ${tuning.pages} 页；列表抓完即停）并回查最多 ${tuning.anchors} 个均匀分布的公开样本，取其本场真实 parse rankPercent 作为锚点 → 本地按值定位 + 分段线性插值估计（锚点之间为 ≈；低于最低有效锚点时按 0→该锚点比例估算 ≈；高于顶部且顶部有真实锚点时为 ≥；其余无法定位的情况不给分）；本口径不抓取、不评估承伤 DTPS`,
    displayNote: '公开区服专精曲线估计分（≈/≥，0–100，越高越好），不是 WCL 官方对本玩家的评分；职业、专精、颜色图标取整份日志统一档案（以最后一场成功击杀为准，支持本地人工校正）；锚点来自真实 parse rankPercent（WCL 全球口径），锚点之间为分段线性插值估计；低于最低有效锚点时按「0分→该锚点」的数值比例外推一个 ≈ 近似分，这是低分段的粗略估算，不是上限/下限，也不是官方保底分；高于顶部且顶部有真实锚点时显示 ≥ 顶部锚点分参考；其余无法定位的情况不给分（不编造）；本地装等/分桶未知、整场 DPS/HPS 与 WCL parse 口径近似，存在误差；整份日志所有场次共用曲线并一次性冻结，除非手动重新匹配。仅请求固定的 WCL 公开数据，绝不上传本地日志、玩家名、GUID 或数值。',
    fetchedAt: Math.max(...blobs.map((b) => Number(b.fetchedAt) || 0)),
    parameters: { leaderboardPages: tuning.pages, scoreAnchors: tuning.anchors },
    classes: classSummaries, rows: outRows, warnings: uniqWarnings, classErrors, curveErrors,
  };
  if (!logFile) return success;
  const entry = await saveSnapshot(cfg, logFile, seg, encounterId, opts.encounterName || success.encounter?.name || '', success);
  return withSnapshot(success, entry, { fromSnapshot: false });
}

/* ===================== v0.11 log-level ranking pipeline ===================== */
// One background job per log hash shares spec curves across every boss fight,
// fetches only as many leaderboard pages as the lowest local value needs, asks
// for a handful of real parse-score anchors, and freezes one final result for
// the whole log. DTPS is deliberately NOT fetched/graded by this pipeline.

// v3: job/final records became region-aware (default region + per-fight GLOBAL
// overrides). Older frozen finals are intentionally ignored and rebuilt from
// the still-fresh on-disk spec curves, so no WCL points are spent refetching
// curves whose region, spec, metric and coverage are unchanged.
const LOG_RANK_VERSION = 3;

/** Stable, privacy-safe identity of a local log file (path + size + mtime + head/tail bytes). */
export function logHashFor(logFile) {
  const abs = path.resolve(String(logFile || ''));
  const h = createHash('sha1');
  h.update(abs.toLowerCase());
  try {
    const st = fs.statSync(abs);
    h.update('|' + st.size + '|' + Math.round(st.mtimeMs));
    const fd = fs.openSync(abs, 'r');
    try {
      const len = 64 * 1024;
      const head = Buffer.alloc(len); const tail = Buffer.alloc(len);
      const hn = fs.readSync(fd, head, 0, len, 0);
      const tn = fs.readSync(fd, tail, 0, len, Math.max(0, st.size - len));
      h.update(head.subarray(0, hn)); h.update(tail.subarray(0, tn));
    } finally { fs.closeSync(fd); }
  } catch { /* nonexistent file: path-only identity */ }
  return h.digest('hex');
}

function rankJobsDir(cfg) { return path.join(cfg.cacheDir, 'log-ranks', 'jobs'); }
function rankLogsDir(cfg) { return path.join(cfg.cacheDir, 'log-ranks', 'logs'); }
function rankJobFile(cfg, hash) { return path.join(rankJobsDir(cfg), String(hash) + '.json'); }
function rankFinalFile(cfg, hash) { return path.join(rankLogsDir(cfg), String(hash) + '.json'); }
function readJsonFileSafe(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }
function writeJsonAtomicSync(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.' + Date.now() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value), 'utf8');
  fs.renameSync(tmp, file);
}
function loadRankJobFile(cfg, hash) {
  const job = readJsonFileSafe(rankJobFile(cfg, hash));
  if (!job || job.logHash !== hash) return null;
  if (job.version === LOG_RANK_VERSION) return job;
  // v0.15.x jobs (TW-only keys, no per-need region) are upgradeable: their
  // completed curve blobs stay valid. ensureRankJob() below re-keys/carries
  // fresh results into the v3 job, so an upgrade does not re-spend WCL points.
  if (job.version === 2 && job.status === 'done' && job.results && job.ctx) return { ...job, version: LOG_RANK_VERSION };
  return null;
}
function saveRankJobFile(cfg, job) { writeJsonAtomicSync(rankJobFile(cfg, job.logHash), job); }
function loadRankFinalFile(cfg, hash) {
  const fin = readJsonFileSafe(rankFinalFile(cfg, hash));
  if (!(fin && (fin.version === LOG_RANK_VERSION || fin.version === 2) && fin.logHash === hash && fin.fights)) return null;
  if (fin.complete === false) return null;
  // v0.11.0 froze one real-log result after WCL's "no database points
  // remaining" error had been misclassified as a permanent per-need failure.
  // Never trust such a degraded final again; recognise it by curveMissing rows.
  for (const f of Object.values(fin.fights)) {
    for (const r of (f && f.rows) || []) {
      for (const m of ['dps', 'hps']) {
        if (r && r[m] && r[m].curveMissing) return null;
      }
    }
  }
  return fin;
}

function isQuotaFailureResult(res) {
  if (!res || res.ok) return false;
  const e = res.error || {};
  return e.kind === 'quota' || isQuotaMessage(e.message || '');
}

function isNetworkFailureResult(res) {
  return !!(res && !res.ok && res.error && res.error.kind === 'network');
}

/**
 * Self-heal jobs that recorded a failure which must never be treated as final:
 * v0.11.0 quota errors ("no database points remaining"), and pre-0.15.1
 * network/5xx failures that exhausted the old three-attempt cap and left the
 * whole log permanently failed. Only those failed needs are retried; completed
 * curve results are kept so no points are wasted. Returns true when changed.
 */
function repairBrokenRankJob(job, cfg) {
  if (!job || !job.results) return false;
  let changed = false;
  for (const need of job.needs || []) {
    const res = job.results[need.key];
    if (res && (isQuotaFailureResult(res) || isNetworkFailureResult(res))) { delete job.results[need.key]; changed = true; }
  }
  if (changed) {
    if (job.status === 'done' || job.status === 'failed') {
      job.status = 'pending'; job.waitReason = null; job.nextRunAt = null; job.retry = null; job.finalizedAt = null;
    }
    job.lastError = null; job.updatedAt = Date.now();
    try { fs.unlinkSync(rankFinalFile(cfg, job.logHash)); } catch { /* no stale final */ }
  }
  return changed;
}

/**
 * Collect every boss fight of one parsed log into a serialisable ranking
 * context. Each row carries its canonical public profile (same class colour,
 * spec icon and curve for every fight page).
 */
export function buildLogRankContext(model, cfg = {}) {
  if (!model || !Array.isArray(model.segments)) return null;
  const canonical = canonicalProfiles(model, cfg || {});
  const fights = [];
  for (const seg of model.segments) {
    if (!seg || !seg.isEncounter || !(Number(seg.encounterId) > 0)) continue;
    const durationSec = Math.max(0, Number(seg.durationMs) || 0) / 1000;
    if (!(durationSec > 0)) continue;
    const rows = [];
    for (const [guid, p] of seg.players.entries()) {
      if (!p) continue;
      if (!(Number(p.damage) > 0 || Number(p.heal) > 0 || Number(p.taken) > 0 || Number(p.casts) > 0 || Number(p.deaths) > 0)) continue;
      rows.push({
        guid, name: p.name || '',
        dps: Math.round(((Number(p.damage) || 0) / durationSec) * 10) / 10,
        hps: Math.round(((Number(p.heal) || 0) / durationSec) * 10) / 10,
        dtps: Math.round(((Number(p.taken) || 0) / durationSec) * 10) / 10,
        profile: publicProfile(canonical.get(guid)),
      });
    }
    if (!rows.length) continue;
    const missing = rows.filter((r) => !r.profile);
    if (missing.length) {
      for (const p of inferProfiles(seg, missing, loadSpecOverrides(cfg || {}))) {
        const row = rows.find((r) => r.guid === p.guid);
        if (row) row.profile = publicProfile(p);
      }
    }
    fights.push({
      segId: seg.id, fightKey: matchFightKey(seg, Number(seg.encounterId)),
      encounterId: Number(seg.encounterId), encounterName: seg.name || ('遭遇 #' + seg.encounterId),
      success: Number(seg.success) === 1, durationMs: Number(seg.durationMs) || 0, rows,
    });
  }
  const logFile = typeof model.logFile === 'string' ? model.logFile : '';
  return { logFile, logHash: logFile ? logHashFor(logFile) : '', fights };
}

function rankNeedsFromContext(ctx, cfg = {}) {
  const map = new Map();
  const overrides = loadSpecOverrides(cfg || {});
  for (const fight of (ctx && ctx.fights) || []) {
    for (const row of fight.rows || []) {
      const prof = row.profile;
      if (!prof || !prof.classId || !prof.specKey) continue;
      if (prof.specConfidence !== 'high' && prof.specConfidence !== 'medium') continue;
      const metric = prof.specRole === 'dps' ? 'dps' : prof.specRole === 'heal' ? 'hps' : null;
      if (!metric) continue;
      const cls = CLASS_BY_ID.get(prof.classId);
      const spec = (WCL_SPEC_DEFS[prof.classId] || []).find((s) => s.key === prof.specKey);
      if (!cls || !spec) continue;
      const region = specCurveRegionFor(row.name || prof.name, fight.encounterId, cfg, overrides);
      const baseKey = `${fight.encounterId}|${prof.classId}|${spec.key}|${metric}`;
      // Keep the historical key for the configured default region so existing
      // cached job results can be carried over. Non-default regions get a suffix.
      const key = region === specCurveRegion(cfg) ? baseKey : `${baseKey}|${region}`;
      if (!map.has(key)) {
        map.set(key, {
          key, encounterId: fight.encounterId, encounterName: fight.encounterName || '',
          classId: cls.id, className: cls.zh, classEn: cls.en,
          specKey: spec.key, specZh: spec.zh, specEn: spec.en, metric, region, lowestLocal: null,
        });
      }
      const need = map.get(key);
      const v = Number(row[metric]) || 0;
      if (need.lowestLocal === null || v < need.lowestLocal) need.lowestLocal = v;
    }
  }
  return [...map.values()].map((n) => ({ ...n, lowestLocal: Math.round((Number(n.lowestLocal) || 0) * 10) / 10 }));
}

function rankNeedLabel(need) { return `${need.className}·${need.specZh}·${String(need.metric).toUpperCase()}`; }

/** Create (or reuse) the persistent job for a log context. force restarts result assembly but keeps fresh shared curves. */
export function ensureRankJob(ctx, cfg, force = false) {
  if (!ctx || !Array.isArray(ctx.fights) || !ctx.fights.length) return null;
  if (!ctx.logHash) {
    ctx.logHash = ctx.logFile ? logHashFor(ctx.logFile)
      : createHash('sha1').update(JSON.stringify((ctx.fights || []).map((f) => [f.encounterId, f.segId, (f.rows || []).map((r) => r.guid)]))).digest('hex');
  }
  const hash = ctx.logHash;
  const needs = rankNeedsFromContext(ctx, cfg);
  const signature = JSON.stringify(needs.map((n) => [n.key, n.lowestLocal, n.region]));
  const storedCtx = { logFile: ctx.logFile || '', fights: ctx.fights };
  let job = loadRankJobFile(cfg, hash);
  if (job && repairBrokenRankJob(job, cfg)) saveRankJobFile(cfg, job);
  if (!job && !force) {
    const fin = loadRankFinalFile(cfg, hash);
    if (fin && fin.signature === signature) {
      job = {
        version: LOG_RANK_VERSION, logHash: hash, logFile: ctx.logFile || '', createdAt: fin.finalizedAt || Date.now(),
        updatedAt: Date.now(), status: 'done', waitReason: null, nextRunAt: null, retry: null, needs, signature, results: {},
        ctx: storedCtx, finalizedAt: fin.finalizedAt || Date.now(), lastError: null,
      };
      saveRankJobFile(cfg, job);
      return job;
    }
  }
  if (force || !job || job.signature !== signature) {
    const prevJob = job;
    const carried = {};
    if (!force && prevJob && prevJob.results) {
      const ttlMs = Math.max(60 * 1000, numberOr(cfg.referenceTtlMs, cfg.cacheTtlMs));
      for (const need of needs) {
        const prev = prevJob.results[need.key];
        const b = prev && prev.ok && prev.blob;
        if (b && b.version === SPEC_CURVE_VERSION && b.region === need.region && (Date.now() - Number(b.fetchedAt || 0)) < ttlMs) carried[need.key] = prev;
      }
    }
    job = {
      version: LOG_RANK_VERSION, logHash: hash, logFile: ctx.logFile || '', createdAt: (job && job.createdAt) || Date.now(),
      updatedAt: Date.now(), status: 'pending', waitReason: null, nextRunAt: null, retry: null, needs, signature,
      results: carried, ctx: storedCtx, finalizedAt: null, lastError: null,
    };
    // The old frozen matrix no longer matches the configured specs/regions.
    // Remove it so the overview cannot keep serving stale scores while the new
    // job is running.
    try { fs.unlinkSync(rankFinalFile(cfg, hash)); } catch { /* no stale final */ }
    if (force) fatal = null;
  } else {
    job.ctx = storedCtx;
    job.logFile = ctx.logFile || job.logFile || '';
  }
  job.updatedAt = Date.now();
  saveRankJobFile(cfg, job);
  return job;
}

function remainingPointsNow() {
  if (!rateState) return null;
  if (rateState.resetAt <= Date.now()) return rateState.limitPerHour;
  return Math.max(0, rateState.limitPerHour - rateState.spent);
}

function scheduleRankJob(job, cfg) {
  if (!job || !job.logHash) return;
  const hash = job.logHash;
  const prev = rankTimers.get(hash);
  if (prev) { try { clearTimeout(prev); } catch { /* ignore */ } rankTimers.delete(hash); }
  const waitMs = Math.max(1000, Math.min(24 * 3600 * 1000, (Number(job.nextRunAt) || Date.now() + 30000) - Date.now()));
  const t = setTimeout(() => {
    rankTimers.delete(hash);
    const cur = loadRankJobFile(cfg, hash);
    if (!cur || cur.status === 'done' || cur.status === 'failed') return;
    if (cur.status === 'waiting' && cur.nextRunAt && cur.nextRunAt > Date.now() + 500) { scheduleRankJob(cur, cfg); return; }
    void runLogRankJob(hash, cfg).catch(() => {});
  }, waitMs);
  if (t && typeof t.unref === 'function') t.unref();
  rankTimers.set(hash, t);
}

function buildRankFinalFromJob(job, cfg) {
  const tuning = wclV2Tuning(cfg);
  const warnings = []; let newest = 0;
  for (const need of job.needs || []) {
    const res = job.results && job.results[need.key];
    if (res && res.ok && res.blob) {
      const b = res.blob;
      newest = Math.max(newest, Number(b.fetchedAt) || 0);
      for (const w of (b.warnings || [])) warnings.push(w);
      if (b.samples && b.samples.pagesCapped) warnings.push(`${rankNeedLabel(need)}：${b.region || need.region || specCurveRegion(cfg)} 区公开榜在最大 ${b.samples.pages} 页仍有更多行，已取 ${b.samples.rows} 行（近似截断；低于最低有效锚点仅按该锚点比例估算 ≈ 近似分）`);
    }
  }
  const fights = {};
  for (const f of job.ctx.fights || []) {
    const rows = (f.rows || []).map((row) => buildRankFinalRow(row, f, job, cfg));
    fights[String(f.segId)] = {
      segId: f.segId, fightKey: f.fightKey || '', encounterId: f.encounterId, encounterName: f.encounterName || '',
      success: !!f.success, rows,
    };
  }
  const complete = (job.needs || []).every((need) => job.results && job.results[need.key] && job.results[need.key].ok);
  const regions = [...new Set((job.needs || []).map((n) => normalizeOverrideRegion(n.region) || specCurveRegion(cfg)))];
  return {
    version: LOG_RANK_VERSION, logHash: job.logHash, logFile: job.logFile || '',
    apiVersion: 'v2', available: true, scoreMethod: 'wcl-spec-curve', region: specCurveRegion(cfg), referenceRegion: specCurveRegion(cfg),
    regions, signature: job.signature || '',
    finalizedAt: Date.now(), fetchedAt: newest || Date.now(), complete, fights,
    warnings: [...new Set(warnings)],
    parameters: { maxPages: tuning.pages, anchors: tuning.anchors, curveTtlHours: Math.round(((Number(cfg.referenceTtlMs) || 0) / 3600000) * 100) / 100 },
  };
}

function buildRankFinalRow(row, fight, job, cfg) {
  const prof = row.profile || {};
  const r1 = (x) => Math.round((Number(x) || 0) * 10) / 10;
  const metricCell = (metric) => {
    const v = r1(row[metric]);
    const empty = (reason, extra = {}) => ({ value: v, score: null, edge: null, sampleN: 0, scoreSampleN: 0, notScored: true, notScoredReason: reason, ...extra });
    if (!prof.classId) return empty('class-unknown');
    if (!prof.specKey || (prof.specConfidence !== 'high' && prof.specConfidence !== 'medium')) return empty('spec-unknown');
    if (prof.specRole === 'tank') return empty('tank');
    const primary = prof.specRole === 'heal' ? 'hps' : 'dps';
    if (metric !== primary) return empty(metric === 'hps' ? 'dps-spec-nonprimary' : 'heal-spec-nonprimary');
    const defaultRegion = specCurveRegion(cfg);
    const curveRegion = specCurveRegionFor(row.name, fight.encounterId, cfg);
    const baseKey = `${fight.encounterId}|${prof.classId}|${prof.specKey}|${metric}`;
    // Non-default region needs are stored under a suffixed key by
    // rankNeedsFromContext(); the final row must resolve the same entry.
    const key = curveRegion === defaultRegion ? baseKey : `${baseKey}|${curveRegion}`;
    const res = job.results && job.results[key];
    if (!res || !res.ok || !res.blob) {
      return { value: v, score: null, edge: null, sampleN: 0, scoreSampleN: 0, region: curveRegion, notScored: false, curveMissing: true, note: '专精参考曲线获取失败：' + ((res && res.error && res.error.message) || '原因未知') };
    }
    const blob = res.blob; const region = normalizeOverrideRegion(blob.region) || ''; const mapped = matchWclSpecCurve(v, blob);
    if (mapped.score === null) {
      if (mapped.edge === 'below-range' || mapped.edge === 'above-range') {
        const below = mapped.edge === 'below-range';
        return { value: v, score: null, edge: null, region, sampleN: blob.values.length, scoreSampleN: blob.anchors.length, notScored: true, notScoredReason: mapped.edge,
          note: below ? '本地数值低于已抓取公开榜的最低有效锚点，且缺少可用于按比例估算的正数锚点值，本次不给分（不编造）。' : '本地数值高于已抓取公开榜的锚点覆盖范围，本次不给分（不编造）。' };
      }
      return { value: v, score: null, edge: null, region, sampleN: blob.values.length, scoreSampleN: blob.anchors.length, notScored: false, note: '本地数值无法在该专精曲线上定位' };
    }
    const s = blob.samples || {};
    return {
      value: v, score: mapped.score, edge: mapped.edge, region, sampleN: blob.values.length, scoreSampleN: blob.anchors.length,
      curve: {
        pages: s.pages, rows: s.rows, anchors: s.anchors, anchorsTried: s.anchorsTried, anchorsWanted: s.anchorsWanted,
        pagesCapped: s.pagesCapped !== undefined ? !!s.pagesCapped : !!s.hasMorePages, reachedTarget: !!s.reachedTarget,
        topValue: s.topValue, bottomValue: s.bottomValue, topScore: s.topScore, bottomScore: s.bottomScore, rankIndex: mapped.rankIndex,
        estimateMethod: mapped.edge === 'below-est' ? 'zero-to-lowest-anchor-proportional' : null,
        estimateAnchorValue: mapped.edge === 'below-est' ? mapped.estimateAnchorValue : null,
        estimateAnchorScore: mapped.edge === 'below-est' ? mapped.estimateAnchorScore : null,
      },
    };
  };
  const dps = metricCell('dps'); const hps = metricCell('hps');
  let note = '';
  if (!prof.classId) note = '未能从技能特征识别职业，未匹配 WCL 分数。';
  else if (!prof.specKey || (prof.specConfidence !== 'high' && prof.specConfidence !== 'medium')) {
    note = `专精待确认${prof.specGuessZh ? '（技能倾向：' + prof.specGuessZh + '，证据不足）' : ''}：仅识别为${prof.className}，未给出输出/治疗分。`;
  } else if (prof.specOverride) {
    note = `专精已按本地人工校正为${prof.specZh}（仅本地生效，不上传 WCL）；评分按该专精主指标${prof.specRole === 'tank' ? '，坦克不评输出/治疗分' : ''}。`;
  }
  return {
    guid: row.guid, name: row.name, classId: prof.classId, className: prof.className, classEn: prof.classEn,
    specKey: prof.specKey, specZh: prof.specZh, specEn: prof.specEn, specRole: prof.specRole,
    specConfidence: prof.specConfidence, specGuessZh: prof.specGuessZh,
    specSource: prof.specSource || 'fingerprint', specOverride: !!prof.specOverride,
    profileFromSeg: prof.profileFromSeg, profileFromEncounter: prof.profileFromEncounter,
    dps, hps, dtps: { value: r1(row.dtps), lowPercent: null, sampleN: 0, notScored: true, notEvaluated: true }, note,
  };
}

/**
 * Read-only matrix for the log-wide scoring overview page.
 *
 * It only serves the frozen v0.12 result (or the existing background job's
 * progress). It never calls WCL and never uploads anything. Tanks are counted
 * but deliberately excluded from the score matrices; each confident DPS spec
 * contributes its primary DPS score and each confident healer its HPS score.
 */
export function buildWclOverview(model, cfg) {
  cfg = cfg || loadWclConfig();
  const region = specCurveRegion(cfg);
  const base = {
    ok: true, approximate: true, uploadsLocalLog: false,
    apiVersion: 'v2', scoreMethod: 'wcl-spec-curve', region, referenceRegion: region,
    configPath: cfg.configPath, credentialsPath: cfg.credentialsPath,
  };
  const ctx = buildLogRankContext(model, cfg);
  if (!ctx || !Array.isArray(ctx.fights) || !ctx.fights.length) {
    return { ...base, available: false, pending: false, reasonCode: 'no-log', reason: '当前日志没有可用于全日志总览的整场首领战。' };
  }
  // 总览只汇总成功击杀的首领战：失败尝试既不出现在矩阵里，也不参与
  // 场次、最低本地值、均分或覆盖统计。冻结任务仍可按原口径包含失败场。
  const includedFights = ctx.fights.filter((f) => !!f.success);
  const failedExcluded = ctx.fights.length - includedFights.length;
  if (!includedFights.length) {
    return { ...base, available: false, pending: false, reasonCode: 'no-kills', reason: '当前日志没有成功击杀的首领战；失败的战斗不计入评分总览。' };
  }
  if (!ctx.logHash) {
    ctx.logHash = createHash('sha1').update(JSON.stringify(ctx.fights.map((f) => [f.encounterId, f.segId, (f.rows || []).map((r) => r.guid)]))).digest('hex');
  }
  const hash = ctx.logHash;
  let fin = loadRankFinalFile(cfg, hash);
  const expectedSignature = JSON.stringify(rankNeedsFromContext(ctx, cfg).map((n) => [n.key, n.lowestLocal, n.region]));
  // v2 finals predate per-need regions and signatures: they stay readable
  // until the background job is upgraded to v3 (which re-keys fresh blobs
  // without fetching them again). Only validate v3 signatures.
  if (fin && fin.version === LOG_RANK_VERSION && fin.signature !== expectedSignature) fin = null;
  if (!fin) {
    if (!(cfg.clientId && cfg.clientSecret)) {
      const oldJob = loadRankJobFile(cfg, hash);
      if (oldJob) return pendingRankResult(oldJob, base);
      return { ...base, available: false, pending: false, reasonCode: 'no-key', reason: '未配置 WCL V2 OAuth 凭证（wcl-api.json 的 clientId/clientSecret），暂时无法显示全日志评分总览。' };
    }
    let job = loadRankJobFile(cfg, hash);
    if (job && job.status === 'done') {
      if (job.signature !== expectedSignature) {
        // Region/manual-override signature changed: re-key and carry fresh
        // curve blobs into the new job instead of discarding them.
        job = ensureRankJob(ctx, cfg, false);
      } else {
        // Same recovery contract as estimateWclV2: a missing/damaged final is rebuilt.
        job.status = 'pending'; job.results = {}; job.finalizedAt = null; job.updatedAt = Date.now();
        saveRankJobFile(cfg, job);
      }
    }
    triggerLogRankJob(ctx, cfg);
    job = loadRankJobFile(cfg, hash) || job;
    if (!job) return { ...base, available: false, pending: false, reasonCode: 'no-log', reason: '缺少可用的日志排名任务。' };
    return pendingRankResult(job, base);
  }

  const round1 = (x) => Math.round((Number(x) || 0) * 10) / 10;
  const segById = new Map((model.segments || []).map((s) => [String(s.id), s]));
  const attemptByEncounter = new Map();
  const fights = [];
  for (const f of includedFights) {
    const ff = fin.fights[String(f.segId)];
    if (!ff || Number(ff.encounterId) !== Number(f.encounterId)) {
      return { ...base, available: false, pending: false, reasonCode: 'unavailable', reason: '整份日志的冻结评分结果缺少部分首领战，请在单场页面手动重新匹配后再查看总览。' };
    }
    const encKey = String(f.encounterId || f.encounterName);
    const attempt = (attemptByEncounter.get(encKey) || 0) + 1;
    attemptByEncounter.set(encKey, attempt);
    const seg = segById.get(String(f.segId)) || {};
    fights.push({
      segId: f.segId, order: fights.length + 1, attempt,
      encounterId: f.encounterId, encounterName: f.encounterName || seg.name || ('遭遇 #' + f.encounterId),
      success: !!f.success,
      durationSec: round1((Number(seg.durationMs) || Number(f.durationMs) || 0) / 1000),
      rows: ff.rows || [],
    });
  }

  const excluded = { tanks: new Set(), unknown: new Set() };
  const playerMaps = { dps: new Map(), heal: new Map() };
  for (const fight of fights) {
    for (const row of fight.rows) {
      const role = row.specRole;
      const key = row.guid || row.name || '';
      const confident = row.specConfidence === 'high' || row.specConfidence === 'medium';
      if (role === 'tank') { excluded.tanks.add(key); continue; }
      if ((role !== 'dps' && role !== 'heal') || !confident) { excluded.unknown.add(key); continue; }
      const map = playerMaps[role];
      let player = map.get(key);
      if (!player) {
        player = {
          guid: row.guid || '', name: row.name || '', classId: row.classId, className: row.className || '', classEn: row.classEn || '',
          specKey: row.specKey || '', specZh: row.specZh || '', specEn: row.specEn || '', specRole: role,
          specConfidence: row.specConfidence || '', specOverride: !!row.specOverride, specSource: row.specSource || '',
          cellMap: new Map(),
        };
        map.set(key, player);
      }
      const m = row[role === 'dps' ? 'dps' : 'hps'] || {};
      const score = m.score !== null && m.score !== undefined && Number.isFinite(Number(m.score)) ? Number(m.score) : null;
      player.cellMap.set(String(fight.segId), {
        segId: fight.segId, score, edge: m.edge || null, region: m.region || '',
        value: m.value !== undefined && m.value !== null && Number.isFinite(Number(m.value)) ? Number(m.value) : null,
        notScored: !!m.notScored, notScoredReason: m.notScoredReason || '', curveMissing: !!m.curveMissing, note: m.note || '',
        sampleN: Number(m.sampleN) || 0, scoreSampleN: Number(m.scoreSampleN) || 0, curve: m.curve || null,
      });
    }
  }

  function finishGroup(role, label, metricLabel) {
    const players = [...playerMaps[role].values()].map((p) => {
      const cells = fights.map((fight) => p.cellMap.get(String(fight.segId)) || null);
      const scored = cells.filter((c) => c && typeof c.score === 'number');
      const sum = scored.reduce((acc, c) => acc + c.score, 0);
      return {
        guid: p.guid, name: p.name, classId: p.classId, className: p.className, classEn: p.classEn,
        specKey: p.specKey, specZh: p.specZh, specEn: p.specEn, specRole: p.specRole,
        specConfidence: p.specConfidence, specOverride: p.specOverride, specSource: p.specSource,
        cells,
        average: { score: scored.length ? round1(sum / scored.length) : null, n: scored.length, total: fights.length, bounded: scored.filter((c) => c.edge === 'above' || c.edge === 'below').length },
      };
    });
    players.sort((a, b) => {
      const av = a.average.score === null ? -Infinity : a.average.score;
      const bv = b.average.score === null ? -Infinity : b.average.score;
      if (av !== bv) return bv - av;
      return String(a.name).localeCompare(String(b.name), 'zh-CN');
    });
    let present = 0, scored = 0, approximate = 0, above = 0, below = 0, notScored = 0, missing = 0, sum = 0;
    for (const p of players) {
      for (const c of p.cells) {
        if (!c) { missing++; continue; }
        present++;
        if (typeof c.score === 'number') {
          scored++; sum += c.score;
          if (c.edge === 'above') above++; else if (c.edge === 'below') below++; else approximate++;
        } else notScored++;
      }
    }
    return {
      role, label, metricLabel, players,
    stats: { players: players.length, present, scored, approximate, above, below, bounded: above + below, notScored, missing, avgScore: scored ? round1(sum / scored) : null },
    };
  }
  const groups = [finishGroup('dps', '伤害输出', 'DPS'), finishGroup('heal', '治疗', 'HPS')];
  const bosses = new Map();
  for (const fight of fights) {
    const k = String(fight.encounterId);
    if (!bosses.has(k)) bosses.set(k, { encounterId: fight.encounterId, name: fight.encounterName, attempts: 0, kills: 0 });
    const b = bosses.get(k);
    b.attempts++; if (fight.success) b.kills++;
  }
  const totals = groups.reduce((acc, g) => {
    acc.scored += g.stats.scored; acc.present += g.stats.present; acc.notScored += g.stats.notScored;
    acc.missing += g.stats.missing; acc.above += g.stats.above; acc.below += g.stats.below; acc.sum += (g.stats.avgScore || 0) * g.stats.scored;
    return acc;
  }, { scored: 0, present: 0, notScored: 0, missing: 0, above: 0, below: 0, sum: 0 });
  const publicFights = fights.map(({ rows, ...rest }) => rest);
  const regions = [...new Set(groups.flatMap((g) => g.players.flatMap((p) => p.cells)).filter(Boolean).map((c) => c.region).filter(Boolean))];
  return {
    ...base, available: true, pending: false, complete: true, logFrozen: true,
    version: fin.version, logHash: hash, finalizedAt: fin.finalizedAt, fetchedAt: fin.fetchedAt,
    region: fin.region || region, referenceRegion: fin.referenceRegion || fin.region || region,
    parameters: fin.parameters || {}, warnings: fin.warnings || [], regions,
    fights: publicFights, groups,
    uniqueBosses: [...bosses.values()],
    excluded: { tanks: excluded.tanks.size, unknown: excluded.unknown.size },
    summary: {
      fights: fights.length, kills: fights.length,
      fails: 0, failedExcluded, uniqueBosses: bosses.size,
      players: groups.reduce((n, g) => n + g.stats.players, 0),
      scoredCells: totals.scored, presentCells: totals.present, notScoredCells: totals.notScored, missingCells: totals.missing,
      aboveCells: totals.above, belowCells: totals.below,
      avgScore: totals.scored ? round1(totals.sum / totals.scored) : null,
      tanksHidden: excluded.tanks.size, unknownHidden: excluded.unknown.size,
    },
    displayNote: '全日志专精曲线估算总览：仅汇总成功击杀的首领战，失败战斗不计入场次、矩阵与均分；仅读取本机已冻结结果，输出专精只列 DPS、治疗专精只列 HPS；坦克与专精待确认不列分。≈ 包含锚点之间插值与低于最低有效锚点的比例估算，≥ 为高于顶部真实锚点的参考；均为参考估算，不是 WCL 官方对本玩家的评分；场均分是各已评场次的算术平均，不是官方综合分。',
  };
}

/** Run/resume the single background job for a log hash. One job at a time per hash. */
export async function runLogRankJob(hash, cfg) {
  cfg = cfg || loadWclConfig();
  if (rankRunning.has(hash)) return rankRunning.get(hash);
  const p = (async () => {
    let job = loadRankJobFile(cfg, hash);
    if (!job) return job;
    if (repairBrokenRankJob(job, cfg)) saveRankJobFile(cfg, job);
    if (job.status === 'done' || job.status === 'failed') return job;
    job.status = 'running'; job.waitReason = null; job.updatedAt = Date.now();
    saveRankJobFile(cfg, job);
    const tuning = wclV2Tuning(cfg);
    for (const need of job.needs || []) {
      if (job.results && job.results[need.key]) continue;
      const cls = CLASS_BY_ID.get(need.classId);
      const spec = cls ? (WCL_SPEC_DEFS[cls.id] || []).find((s) => s.key === need.specKey) : null;
      if (!cls || !spec) {
        job.results[need.key] = { ok: false, error: { kind: 'data', message: '未知职业或专精定义' } };
        continue;
      }
      const needRegion = normalizeOverrideRegion(need.region) || specCurveRegion(cfg);
      const needCfg = { ...cfg, region: needRegion };
      const cached = loadSpecCurve(needCfg, need.encounterId, cls, spec, need.metric, false);
      const covers = cached && curveCoversValue(cached, need.lowestLocal, tuning.pages);
      if (!covers) {
        const rem = remainingPointsNow();
        const cost = tuning.pages + tuning.anchors;
        const margin = Math.max(0, Number(cfg.budgetMargin) || 0);
        if (rem !== null && rem < cost + margin) {
          job.status = 'waiting'; job.waitReason = 'budget';
          job.nextRunAt = rateState && rateState.resetAt > Date.now() ? rateState.resetAt : Date.now() + 60000;
          job.updatedAt = Date.now(); saveRankJobFile(cfg, job); scheduleRankJob(job, cfg);
          return job;
        }
      }
      try {
        const blob = await estimateSpecCurve(needCfg, need.encounterId, cls, spec, need.metric, false, { lowestLocal: need.lowestLocal });
        job.results[need.key] = { ok: true, blob };
        job.retry = null; job.lastError = null;
        job.updatedAt = Date.now(); saveRankJobFile(cfg, job);
      } catch (e) {
        if (e && e.kind === 'quota') {
          // Reaching WCL's quota response means the transport is healthy again.
          // Do not carry an earlier transient network failure toward the retry cap.
          job.retry = null;
          job.status = 'waiting'; job.waitReason = 'quota';
          job.nextRunAt = Number(e.until) || quotaUntil(); job.lastError = briefError(e);
          job.updatedAt = Date.now(); saveRankJobFile(cfg, job); scheduleRankJob(job, cfg);
          return job;
        }
        if (e && e.kind === 'auth') {
          job.results[need.key] = { ok: false, error: { kind: 'auth', message: 'WCL V2 OAuth 凭证无效或已失效，无法读取公开参考曲线。' } };
          job.status = 'failed'; job.waitReason = 'auth';
          job.lastError = 'WCL V2 OAuth 凭证无效或已失效，无法读取公开参考曲线。';
          job.updatedAt = Date.now(); saveRankJobFile(cfg, job);
          return job;
        }
        if (e && e.kind === 'network') {
          const prev = job.retry && job.retry.key === need.key ? job.retry : { key: need.key, count: 0 };
          prev.count += 1; job.retry = prev;
          // Network errors, timeouts, 429 and 5xx are transient transport
          // conditions, not a missing curve. Never turn them into a terminal
          // per-need failure: keep every completed curve and retry only the
          // current need with capped exponential backoff until WCL is back.
          const delays = [30000, 120000, 300000, 900000, 1800000];
          const delay = delays[Math.min(prev.count - 1, delays.length - 1)];
          job.status = 'waiting'; job.waitReason = 'network';
          job.nextRunAt = Date.now() + delay;
          job.lastError = `${rankNeedLabel(need)}：${briefError(e)}（第 ${prev.count} 次网络失败，${Math.round(delay / 1000)} 秒后自动续抓；已完成的结果保留）`;
          job.updatedAt = Date.now(); saveRankJobFile(cfg, job); scheduleRankJob(job, cfg);
          return job;
        }
        job.results[need.key] = { ok: false, error: { kind: (e && e.kind) || 'error', message: briefError(e) } };
        job.retry = null; job.updatedAt = Date.now(); saveRankJobFile(cfg, job);
      }
    }
    try {
      const final = buildRankFinalFromJob(job, cfg);
      if (!final.complete) {
        const failed = (job.needs || []).filter((need) => !(job.results && job.results[need.key] && job.results[need.key].ok));
        job.status = 'failed'; job.waitReason = 'incomplete'; job.nextRunAt = null;
        job.lastError = `有 ${failed.length} 项专精参考曲线未取到（${failed.slice(0, 3).map(rankNeedLabel).join('、')}${failed.length > 3 ? ' 等' : ''}），未冻结日志结果；请稍后重新匹配。`;
        job.updatedAt = Date.now(); saveRankJobFile(cfg, job);
        return job;
      }
      writeJsonAtomicSync(rankFinalFile(cfg, hash), final);
      job.status = 'done'; job.waitReason = null; job.nextRunAt = null; job.finalizedAt = final.finalizedAt;
      job.updatedAt = Date.now(); saveRankJobFile(cfg, job);
    } catch (e) {
      job.status = 'failed'; job.waitReason = 'save'; job.lastError = '写回本地 WCL 排名缓存失败：' + briefError(e);
      job.updatedAt = Date.now(); try { saveRankJobFile(cfg, job); } catch { /* ignore */ }
    }
    return job;
  })();
  rankRunning.set(hash, p);
  try { return await p; } finally { if (rankRunning.get(hash) === p) rankRunning.delete(hash); }
}

/** Fire-and-forget trigger used by /summary once a log is parsed. */
export function triggerLogRankJob(ctx, cfg) {
  if (!ctx || !ctx.fights || !ctx.fights.length) return null;
  cfg = cfg || loadWclConfig();
  if (!(cfg.clientId && cfg.clientSecret)) return null;
  try {
    const job = ensureRankJob(ctx, cfg, false);
    if (!job || job.status === 'done' || job.status === 'failed') return job;
    if (rankRunning.has(job.logHash)) return job;
    if (job.status === 'waiting' && job.nextRunAt && job.nextRunAt > Date.now() + 500) { scheduleRankJob(job, cfg); return job; }
    void runLogRankJob(job.logHash, cfg).catch(() => {});
    return job;
  } catch { return null; }
}

/** Resume unfinished log jobs after a plugin/app restart. */
export function resumeWclRankJobs(cfg) {
  cfg = cfg || loadWclConfig();
  if (!(cfg.clientId && cfg.clientSecret)) return 0;
  let files = [];
  try { files = fs.readdirSync(rankJobsDir(cfg)).filter((f) => f.endsWith('.json')); } catch { return 0; }
  let n = 0;
  for (const file of files) {
    const job = readJsonFileSafe(path.join(rankJobsDir(cfg), file));
    if (!job || job.version !== LOG_RANK_VERSION || !job.logHash) continue;
    if (repairBrokenRankJob(job, cfg)) saveRankJobFile(cfg, job);
    if (job.status === 'done' || job.status === 'failed') continue;
    if (job.status === 'running') { job.status = 'pending'; job.waitReason = null; job.nextRunAt = null; saveRankJobFile(cfg, job); }
    if (rankRunning.has(job.logHash)) continue;
    if (job.status === 'waiting' && job.nextRunAt && job.nextRunAt > Date.now() + 500) scheduleRankJob(job, cfg);
    else void runLogRankJob(job.logHash, cfg).catch(() => {});
    n += 1;
  }
  return n;
}

export function stopWclRankJobs() {
  for (const t of rankTimers.values()) { try { clearTimeout(t); } catch { /* ignore */ } }
  rankTimers.clear();
}

function pendingRankResult(job, base) {
  const total = (job.needs || []).length;
  const done = (job.needs || []).filter((n) => job.results && job.results[n.key] && job.results[n.key].ok).length;
  let reasonCode = 'fetching'; let reason;
  if (job.waitReason === 'quota') {
    reasonCode = 'quota';
    reason = `WCL 数据库点数配额暂时不足，专精曲线后台抓取已暂停（已完成 ${done}/${total}）；额度重置后会自动继续。`;
  } else if (job.waitReason === 'budget') {
    reasonCode = 'budget';
    reason = `WCL 点数预算不足（已完成 ${done}/${total}），已暂停抓取；额度重置后会自动继续，不浪费点数。`;
  } else if (job.waitReason === 'auth') {
    reasonCode = 'auth'; reason = 'WCL V2 OAuth 凭证无效或已失效，无法读取公开参考曲线。';
  } else if (job.waitReason === 'network') {
    reasonCode = 'fetching';
    reason = `网络波动，后台将在稍后自动重试（已完成 ${done}/${total}）。${job.lastError || ''}`;
  } else if (job.status === 'failed') {
    reasonCode = 'unavailable'; reason = job.lastError || 'WCL 专精曲线后台任务失败。';
  } else {
    reason = `WCL 专精曲线正在后台抓取（已完成 ${done}/${total} 项），完成后每场 Boss 战会自动显示统一格式的参考分。`;
  }
  return {
    ...base, available: false, pending: job.status !== 'failed',
    reasonCode, reason, logFrozen: true, frozenAt: null,
    job: {
      logHash: job.logHash, status: job.status, waitReason: job.waitReason || null, total, done,
      nextRunAt: job.nextRunAt || null, lastError: job.lastError || null, updatedAt: job.updatedAt || null,
    },
  };
}

function resultForFight(final, seg, encounterId, rows, base) {
  const fid = seg && seg.id !== undefined ? String(seg.id) : '';
  const fight = final && final.fights ? final.fights[fid] : null;
  if (!fight || Number(fight.encounterId) !== Number(encounterId)) return null;
  const outRows = [];
  for (const r of rows || []) {
    const fr = fight.rows.find((x) => x.guid === r.guid) || fight.rows.find((x) => x.name === r.name);
    if (fr) outRows.push(fr);
  }
  if (!outRows.length) return null;
  const tuning = final.parameters || {};
  const usedRegions = [...new Set(outRows.flatMap((r) => [r.dps && r.dps.region, r.hps && r.hps.region]).filter(Boolean))];
  const usedRegionText = usedRegions.length ? usedRegions.map((r) => r === 'GLOBAL' ? '世界榜（GLOBAL）' : r + ' 区').join(' + ') : ((final.region || 'TW') + ' 区');
  const mixedRegionNote = usedRegions.includes('GLOBAL') ? '；本次标为 GLOBAL 的场次使用世界总榜，其余场次仍用配置的区服榜（当前默认 ' + (final.region || 'TW') + ' 区）' : '';
  return {
    ...base, available: true, scoreMethod: 'wcl-spec-curve', apiVersion: 'v2', region: final.region || base.region, referenceRegion: final.region || base.region, regions: usedRegions,
    fromSnapshot: true, logFrozen: true, frozenAt: final.finalizedAt, fetchedAt: final.fetchedAt, logHash: final.logHash,
    source: `WCL Forever GraphQL V2 公开专精榜 · 本次实际采用 ${usedRegionText}（OAuth；锚点 rankPercent 为 WCL 当前 parse 百分位口径）· 日志级共享任务：按各专精各场次的最低本地值自适应抓取前几页（最多 ${tuning.maxPages || 20} 页，每页最多 100 行），回查最多 ${tuning.anchors || 9} 个公开样本的真实 parse rankPercent 作锚点，本地按数值位置分段线性插值估计输出/治疗参考分；锚点之间为 ≈，低于最低有效锚点时按 0→该锚点比例估算 ≈，高于顶部且顶部有真实锚点时为 ≥，其余无法定位的情况不给分；不抓取、不评估承伤。`,
    displayNote: '公开专精曲线估计分（≈/≥，0–100，越高越好），不是 WCL 官方对本玩家的评分；职业、专精、颜色图标取整份日志统一的档案（以最后一场成功 Boss 战为准，支持本地人工校正）；默认采用配置的区服榜' + mixedRegionNote + '；锚点之间分段线性插值；低于最低有效锚点时按「0分→该锚点」的数值比例外推 ≈ 近似分，不是上限/下限或官方保底分；高于顶部且顶部有真实锚点时为 ≥；其余无法定位不给分；本地装等/分桶未知、整场 DPS/HPS 与 WCL parse 口径近似，存在误差；结果在任务完成后一次性冻结，除非人工校正/配置变化或手动重新匹配。仅请求固定 WCL 公开数据，绝不上传本地日志、玩家名、GUID 或数值。',
    parameters: final.parameters || {}, classes: [], rows: outRows, warnings: final.warnings || [],
  };
}

async function estimateWclV2(opts, baseIn) {
  const cfg = opts.config; const seg = opts.seg; const rows = opts.rows || [];
  const encounterId = Number(opts.encounterId);
  const base = { ...baseIn, region: SPEC_CURVE_REGION, referenceRegion: SPEC_CURVE_REGION, scoreMethod: 'wcl-spec-curve' };
  const force = !!opts.force;
  const logFile = typeof opts.logFile === 'string' && opts.logFile.trim() ? opts.logFile.trim() : '';
  let ctx = null;
  if (opts.logContext && Array.isArray(opts.logContext.fights) && opts.logContext.fights.length) {
    ctx = opts.logContext;
    if (!ctx.logHash) ctx.logHash = logHashFor(ctx.logFile || logFile || 'v0.11-context');
  } else {
    const durationSec = Math.max(0, Number(seg && seg.durationMs) || 0) / 1000 || 1;
    // Ad-hoc callers (tests, scripts) may pass a lightweight seg without
    // encounterId/success; canonicalProfiles filters on those, so fill them in
    // for the synthetic single-fight context instead of silently losing profiles.
    // Lightweight segs may also omit durationMs / per-player numeric totals
    // (legacy tests build players from ability maps only), so derive them
    // from the rows' DPS/HPS/DTPS before inferring the canonical profile.
    const cplayers = new Map();
    for (const [guid, p] of (seg && seg.players ? seg.players.entries() : [])) {
      if (!p) continue;
      const r = rows.find((x) => x.guid === guid) || null;
      cplayers.set(guid, {
        ...p,
        damage: Number(p.damage) > 0 ? Number(p.damage) : (r ? (Number(r.dps) || 0) * durationSec : 0),
        heal: Number(p.heal) > 0 ? Number(p.heal) : (r ? (Number(r.hps) || 0) * durationSec : 0),
        taken: Number(p.taken) > 0 ? Number(p.taken) : (r ? (Number(r.dtps) || 0) * durationSec : 0),
        casts: Number(p.casts) || 0,
        deaths: Number(p.deaths) || 0,
      });
    }
    const cseg = {
      ...seg,
      players: cplayers,
      durationMs: (Number(seg && seg.durationMs) || 0) > 0 ? Number(seg.durationMs) : durationSec * 1000,
      encounterId: Number(seg && seg.encounterId) > 0 ? Number(seg.encounterId) : encounterId,
      success: seg && seg.success !== undefined ? seg.success : 1,
    };
    const canonical = canonicalProfiles({ segments: [cseg] }, cfg);
    const crows = [];
    for (const r of rows) {
      const p = seg && seg.players ? seg.players.get(r.guid) : null;
      const dps = Number(r.dps) || (p ? Math.round(((Number(p.damage) || 0) / durationSec) * 10) / 10 : 0);
      const hps = Number(r.hps) || (p ? Math.round(((Number(p.heal) || 0) / durationSec) * 10) / 10 : 0);
      const dtps = Number(r.dtps) || (p ? Math.round(((Number(p.taken) || 0) / durationSec) * 10) / 10 : 0);
      crows.push({ guid: r.guid, name: r.name, dps, hps, dtps, profile: publicProfile(canonical.get(r.guid) || null) });
    }
    const hash = logFile ? logHashFor(logFile)
      : createHash('sha1').update(`${encounterId}|${seg && seg.id}|${crows.map((r) => r.guid || r.name).join('|')}`).digest('hex');
    ctx = {
      logFile, logHash: hash,
      fights: [{
        segId: seg && seg.id !== undefined ? seg.id : 0, fightKey: logFile ? matchFightKey(seg, encounterId) : '',
        encounterId, encounterName: opts.encounterName || (seg && seg.name) || '', success: Number(cseg.success) === 1,
        durationMs: Number(cseg.durationMs) || 0, rows: crows,
      }],
    };
  }
  if (!(cfg.clientId && cfg.clientSecret)) {
    const fin = loadRankFinalFile(cfg, ctx.logHash);
    if (fin) { const r = resultForFight(fin, seg, encounterId, rows, base); if (r) return r; }
    return { ...base, available: false, reasonCode: 'no-key', reason: '未配置 WCL V2 OAuth 凭证（wcl-api.json 的 clientId/clientSecret），暂时无法读取 WCL 公开参考曲线。' };
  }
  const hash = ctx.logHash;
  // HTTP/UI callers set waitForJob=false so the request returns immediately with
  // progress; the job keeps running in the background and the page polls.
  // Tool callers (and tests) keep the default waiting behaviour.
  const waitForJob = opts.waitForJob !== false;
  if (waitForJob && rankRunning.has(hash)) { try { await rankRunning.get(hash); } catch { /* read job state below */ } }
  let forceNow = force;
  if (forceNow && rankRunning.has(hash)) forceNow = false; // never reset a job that is currently writing results
  let job = ensureRankJob(ctx, cfg, forceNow);
  if (!job) return { ...base, available: false, reasonCode: 'no-log', reason: '缺少可用的日志上下文。' };
  if (job.status === 'done') {
    const fin = loadRankFinalFile(cfg, hash);
    if (fin) { const r = resultForFight(fin, seg, encounterId, rows, base); if (r) return r; }
    // Final file missing/damaged → rebuild.
    job.status = 'pending'; job.results = {}; job.finalizedAt = null; job.updatedAt = Date.now(); saveRankJobFile(cfg, job);
  }
  if (job.status !== 'failed') {
    if (!waitForJob) {
      triggerLogRankJob(ctx, cfg);
      job = loadRankJobFile(cfg, hash) || job;
    } else {
      const due = job.status === 'pending' || (job.status === 'waiting' && (!job.nextRunAt || job.nextRunAt <= Date.now() + 200));
      if (due && !rankRunning.has(hash)) {
        try { await runLogRankJob(hash, cfg); } catch { /* job carries the failure state */ }
        job = loadRankJobFile(cfg, hash) || job;
      } else if (job.status === 'waiting') scheduleRankJob(job, cfg);
    }
  }
  if (job.status === 'done') {
    const fin = loadRankFinalFile(cfg, hash);
    if (fin) { const r = resultForFight(fin, seg, encounterId, rows, base); if (r) return r; }
  }
  return pendingRankResult(job, base);
}

function briefError(e) {
  const msg = String(e && e.message ? e.message : e || '未知错误').replace(/\s+/g, ' ').trim();
  return msg.length > 220 ? msg.slice(0, 220) + '…' : msg;
}

/* ----------------------- legacy ranking-cache fallback ----------------------- */

// Old 0.6.x caches (class-v2-...) only contain public ranking value pools, not
// actual parse scores. When WCL is temporarily unreachable they are still useful
// as a clearly-labelled historical ranking-percentile fallback while the real
// score mapping waits for the user's next manual refresh. They are never passed
// off as WCL class scores.
function legacyCachePool(cfg, encounterId, cls) {
  for (const prefix of ['class-v2', 'class-v3', 'class-v4']) {
    try {
      const blob = JSON.parse(fs.readFileSync(path.join(cfg.cacheDir, `${prefix}-${encounterId}-${cfg.region}-${cls.id}.json`), 'utf8'));
      if (!blob || (blob.version !== 1 && blob.version !== 3 && blob.version !== 4) || Number(blob.encounterId) !== Number(encounterId) ||
        blob.region !== cfg.region || Number(blob.classId) !== cls.id) continue;
      const dps = Array.isArray(blob.dps) ? blob.dps : [];
      const hps = Array.isArray(blob.hps) ? blob.hps : [];
      const dtps = Array.isArray(blob.dtps) ? blob.dtps : [];
      if (dps.length || hps.length || dtps.length) {
        return { dps, hps, dtps, fetchedAt: Number(blob.fetchedAt) || 0, cacheVersion: blob.version };
      }
    } catch { /* try the next old cache layout */ }
  }
  return null;
}

async function legacyFallbackEstimate(cfg, profiles, rows, encounterId, encounterName, base, failure) {
  const byClass = new Map();
  const classSummaries = [];
  const loadedClasses = new Set();
  for (const classId of [...new Set(profiles.map((p) => p.classId).filter(Boolean))]) {
    const cls = CLASS_BY_ID.get(classId);
    const pool = cls ? legacyCachePool(cfg, encounterId, cls) : null;
    if (!pool) continue;
    byClass.set(classId, pool);
    loadedClasses.add(classId);
    classSummaries.push({
      classId: cls.id, className: cls.zh, classEn: cls.en,
      dpsN: pool.dps.length, hpsN: pool.hps.length, dtpsN: pool.dtps.length,
      dtpsReports: 0, scoreDpsN: 0, scoreHpsN: 0, scoreTriedDps: 0, scoreTriedHps: 0,
      legacyCacheVersion: pool.cacheVersion, fetchedAt: pool.fetchedAt, warnings: [],
    });
  }
  if (!byClass.size) return null;
  const fetchedAt = Math.max(...[...byClass.values()].map((b) => Number(b.fetchedAt) || 0));
  const warnings = [`WCL 公开数据读取失败（${failure && failure.reasonCode ? failure.reasonCode : 'unavailable'}），已回退到本机历史榜单缓存；下方是旧榜单排名参考分位，不是 WCL 职业分数。`];
  const missing = [...new Set(profiles.map((p) => p.classId).filter((id) => id && !loadedClasses.has(id)).map((id) => (CLASS_BY_ID.get(id) || {}).zh || ('职业' + id)))];
  if (missing.length) warnings.push(`这些职业没有本机旧榜单缓存：${missing.join('、')}`);
  const outRows = profiles.map((prof) => {
    const row = (rows || []).find((r) => r.guid === prof.guid) || {};
    const blob = prof.classId ? byClass.get(prof.classId) || null : null;
    const pctCell = (value, samples) => {
      const arr = samples || [];
      const valueNum = Number(value) || 0;
      return {
        value: Math.round(valueNum * 10) / 10,
        percentile: arr.length ? percentileRank(valueNum, arr, false) : null,
        sampleN: arr.length,
        score: null, refValue: null, refScore: null, edge: null,
        scoreSampleN: 0, scoreMatchedN: 0, scoreDistance: null,
      };
    };
    const dtpsSampleN = blob ? blob.dtps.length : 0;
    return {
      guid: prof.guid, name: prof.name,
      classId: prof.classId, className: prof.className, classEn: prof.classEn,
      confidence: prof.confidence, confidenceScore: prof.confidenceScore, evidence: prof.evidence, runnerUp: prof.runnerUp,
      dps: pctCell(row.dps || 0, blob && blob.dps),
      hps: pctCell(row.hps || 0, blob && blob.hps),
      dtps: { value: Math.round(Number(row.dtps || 0) * 10) / 10, lowPercent: dtpsSampleN ? percentileRank(row.dtps || 0, blob.dtps, true) : null, sampleN: dtpsSampleN },
      note: !prof.classId ? '未能识别职业' : (!blob ? '该职业没有本机旧榜单缓存' : ''),
    };
  });
  const oldText = fetchedAt ? new Date(fetchedAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '未知时间';
  return {
    ...base, available: true,
    scoreMethod: 'legacy-ranking-percentile',
    scoreKind: 'ranking-percentile',
    legacyFallback: true,
    legacyReasonCode: failure && failure.reasonCode ? failure.reasonCode : 'unavailable',
    legacyReason: (failure && failure.reason) || 'WCL 公共数据暂时不可用',
    legacyCacheFetchedAt: fetchedAt,
    source: `本机历史 WCL Forever 公开榜缓存 · ${cfg.region} 区 · 缓存于 ${oldText} · 同职业历史排名参考分位（不是 WCL 职业分数）`,
    displayNote: 'WCL 暂时不可用，本场先使用昨天/更早的本机旧榜单缓存给出历史排名参考分位（不是 WCL 职业分数）；不请求、不上传本地日志、玩家名或数值。等 WCL 恢复后手动点「重新匹配」才会重新匹配为真实职业分数。',
    fetchedAt,
    classes: classSummaries, rows: outRows, warnings, classErrors: {},
  };
}

/**
 * Estimate WCL-style approximate percentiles for local players.
 * @param {object} opts { seg, rows, encounterId, encounterName, config?, force? }
 */
export async function estimateWclRanks(opts) {
  const { seg, rows } = opts || {};
  const encounterId = Number(opts && opts.encounterId);
  const cfg = (opts && opts.config) || loadWclConfig();
  const apiVersion = apiVersionOf(cfg);
  const base = {
    ok: true, approximate: true, uploadsLocalLog: false, region: cfg.region,
    apiVersion,
    scoreMethod: 'wcl-parse-nearest',
    encounter: { id: Number.isFinite(encounterId) ? encounterId : null, name: (opts && opts.encounterName) || '' },
    configPath: cfg.configPath,
    credentialsPath: cfg.credentialsPath,
  };
  if (!seg || !seg.isEncounter || !Number.isFinite(encounterId) || encounterId <= 0) {
    return { ...base, available: false, reasonCode: 'not-encounter', reason: 'WCL 职业分数仅适用于整场 Boss 遭遇战；全部记录与时间选区不做近似映射。' };
  }
  if (!opts || opts.windowActive) {
    return { ...base, available: false, reasonCode: 'window-active', reason: '当前处于时间选区；WCL 职业分数只能按整场 Boss 战比较，清除选区后恢复。' };
  }
  if (apiVersion === 'v2') {
    return estimateWclV2({
      seg, rows, encounterId, encounterName: opts.encounterName || '', config: cfg, force: !!opts.force,
      logFile: typeof opts.logFile === 'string' ? opts.logFile : '',
      canonicalProfiles: opts.canonicalProfiles,
      logContext: opts.logContext,
      waitForJob: opts.waitForJob,
    }, base);
  }
  const force = !!(opts && opts.force);
  const logFile = typeof opts.logFile === 'string' && opts.logFile.trim() ? opts.logFile.trim() : '';
  const fightKey = logFile ? matchFightKey(seg, encounterId) : '';
  const priorEntry = logFile ? readSnapshot(cfg, logFile, fightKey) : null;
  // Freeze contract: every existing snapshot is authoritative until an explicit
  // force/manual refresh. Reading the same log/fight again never hits WCL, even
  // when class caches expired or WCL is currently failing.
  if (!force && priorEntry) return withSnapshot(priorEntry.result, priorEntry, { fromSnapshot: true });
  const keepPriorOnFailure = (reason) => priorEntry
    ? withSnapshot(priorEntry.result, priorEntry, { fromSnapshot: true, refreshFailed: true, refreshError: reason || 'WCL 公共数据暂时不可用' })
    : null;
  const localProfiles = inferProfiles(seg, rows, loadSpecOverrides(cfg));
  const canonical = opts.canonicalProfiles;
  const profileMap = canonical instanceof Map ? canonical
    : (canonical && typeof canonical === 'object' ? new Map(Object.entries(canonical)) : null);
  const profiles = localProfiles.map((p) => {
    const c = profileMap && profileMap.get(p.guid);
    return c && c.guid === p.guid ? { ...p, ...c } : p;
  });
  const activeClassIds = [...new Set(profiles.map((p) => p.classId).filter(Boolean))];
  if (!activeClassIds.length) {
    return { ...base, available: false, reasonCode: 'no-class', reason: '未能从技能特征识别出任何职业，无法选择职业参考池。' };
  }

  const saveAndReturn = async (result, fromSnapshot) => {
    if (!logFile) return result;
    const entry = await saveSnapshot(cfg, logFile, seg, encounterId, opts.encounterName || result.encounter?.name || '', result);
    return withSnapshot(result, entry, { fromSnapshot: !!fromSnapshot });
  };
  const tryLegacy = async (failure) => {
    if (!logFile) return null;
    const legacy = await legacyFallbackEstimate(cfg, profiles, rows, encounterId, opts.encounterName || '', base, failure);
    if (!legacy || !legacy.available) return null;
    return saveAndReturn(legacy, false);
  };

  const hasCredentials = apiVersion === 'v2' ? !!(cfg.clientId && cfg.clientSecret) : !!cfg.apiKey;
  if (!hasCredentials) {
    const reason = apiVersion === 'v2'
      ? '未配置 WCL V2 OAuth 凭证（wcl-api.json 的 clientId/clientSecret），暂时无法读取 WCL 公开参考数据与样本分数。'
      : '未配置 WCL 公共 API Key，暂时无法读取 WCL 公开参考数据与样本分数。';
    const kept = keepPriorOnFailure(apiVersion === 'v2' ? '未配置 WCL V2 OAuth 凭证' : '未配置 WCL 公共 API Key');
    if (kept) return kept;
    const legacy = await tryLegacy({ reasonCode: 'no-key', reason });
    if (legacy) return legacy;
    return { ...base, available: false, reasonCode: 'no-key', reason, configPath: cfg.configPath, credentialsPath: cfg.credentialsPath };
  }
  if (force) { fatal = null; }
  const settled = await Promise.all(activeClassIds.map(async (classId) => {
    const cls = CLASS_BY_ID.get(classId);
    try { return { cls, blob: await estimateClass(cfg, encounterId, cls, force) }; }
    catch (e) { return { cls, error: e }; }
  }));
  const byClass = new Map(); const classSummaries = []; const warnings = []; const classErrors = {};
  for (const r of settled) {
    if (r.blob) {
      byClass.set(r.cls.id, r.blob);
      classSummaries.push({
        classId: r.cls.id, className: r.cls.zh, classEn: r.cls.en,
        dpsN: r.blob.dps.length, hpsN: r.blob.hps.length, dtpsN: r.blob.dtps.length,
        dtpsReports: (r.blob.samples && r.blob.samples.dtpsReports) || 0,
        scoreDpsN: (r.blob.dpsRefs || []).length, scoreHpsN: (r.blob.hpsRefs || []).length,
        scoreTriedDps: (r.blob.samples && r.blob.samples.scoreTriedDps) || 0,
        scoreTriedHps: (r.blob.samples && r.blob.samples.scoreTriedHps) || 0,
        warnings: r.blob.warnings || [],
      });
      for (const w of (r.blob.warnings || [])) warnings.push(w);
    } else {
      const msg = briefError(r.error);
      classErrors[r.cls.id] = msg;
      warnings.push(`${r.cls.zh} 参考池获取失败：${msg}`);
    }
  }
  if (!byClass.size) {
    const first = settled.find((r) => r.error && r.error);
    const err = first && first.error;
    const reasonCode = err && err.kind === 'auth' ? 'auth' : err && err.kind === 'quota' ? 'quota' : 'unavailable';
    let reason;
    if (reasonCode === 'auth') {
      reason = apiVersion === 'v2'
        ? 'WCL V2 OAuth 凭证无效或已失效，无法读取公开参考榜。'
        : 'WCL 公共 API Key 无效或已失效，无法读取公开参考榜。';
    }
    else if (reasonCode === 'quota') reason = err.message || 'WCL 数据库点数配额已用完，请稍后再刷新参考数据。';
    else reason = 'WCL 暂时不可用：' + briefError(err);
    const failure = {
      ...base, available: false, reasonCode,
      reason,
    };
    const kept = keepPriorOnFailure(reason);
    if (kept) return kept;
    const legacy = await tryLegacy(failure);
    if (legacy) return legacy;
    return failure;
  }
  const outRows = profiles.map((prof) => {
    const row = (rows || []).find((r) => r.guid === prof.guid) || {};
    const blob = prof.classId ? byClass.get(prof.classId) || null : null;
    const pctCell = (value, samples, refs) => {
      const arr = samples || [];
      const valueNum = Number(value) || 0;
      const pct = arr.length ? percentileRank(valueNum, arr, false) : null;
      const mapped = matchWclScore(valueNum, refs);
      return {
        value: Math.round(valueNum * 10) / 10, percentile: pct, sampleN: arr.length,
        score: mapped.score, refValue: mapped.refValue, refScore: mapped.refScore, edge: mapped.edge,
        scoreSampleN: mapped.sampleN, scoreMatchedN: mapped.matchedN, scoreDistance: mapped.distance,
      };
    };
    const dps = pctCell(row.dps || 0, blob && blob.dps, blob && blob.dpsRefs);
    const hps = pctCell(row.hps || 0, blob && blob.hps, blob && blob.hpsRefs);
    const dtpsSampleN = blob ? blob.dtps.length : 0;
    const dtpsLowPct = dtpsSampleN ? percentileRank(row.dtps || 0, blob.dtps, true) : null;
    return {
      guid: prof.guid, name: prof.name,
      classId: prof.classId, className: prof.className, classEn: prof.classEn,
      confidence: prof.confidence, confidenceScore: prof.confidenceScore, evidence: prof.evidence, runnerUp: prof.runnerUp,
      dps, hps,
      dtps: { value: Math.round(Number(row.dtps || 0) * 10) / 10, lowPercent: dtpsLowPct, sampleN: dtpsSampleN },
      note: !prof.classId ? '未能识别职业' : (!blob ? '该职业参考池获取失败：' + (classErrors[prof.classId] || '未知原因') : ''),
    };
  });
  const success = {
    ...base, available: true,
    source: apiVersion === 'v2'
      ? `WCL Forever GraphQL V2 公开榜（OAuth）· ${cfg.region} 区 · 按技能指纹推断职业，取同职业公开样本的真实 WCL parse 分数并按本地 DPS/HPS 最近邻映射；DTPS 来自公开报告伤害表抽样`
      : `WCL Forever 公开榜 · ${cfg.region} 区 · 按技能指纹推断职业，取同职业公开样本的真实 WCL parse 分数并按本地 DPS/HPS 最近邻映射；DTPS 来自公开报告伤害表抽样`,
    displayNote: '近似映射，非 WCL 官方对本玩家的评分；采用命中参考样本在其自身专精内的真实 WCL parse 分数（同职业多专精样本合并、按数值最近邻选取）；仅请求 WCL 公开数据，不上传本地日志、玩家名或数值。',
    fetchedAt: Math.max(...[...byClass.values()].map((b) => Number(b.fetchedAt) || 0)),
    classes: classSummaries, rows: outRows, warnings, classErrors,
  };
  return saveAndReturn(success, false);
}

/** Plain text for the wowlog_wcl_estimate tool / debugging. */
export function renderWclEstimateText(res) {
  const lines = [];
  const legacy = !!(res && res.scoreMethod === 'legacy-ranking-percentile');
  const curveMode = !!(res && res.scoreMethod === 'wcl-spec-curve');
  const fmt = (ts) => Number(ts) ? new Date(Number(ts)).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—';
  lines.push(legacy ? '# WCL 历史参考分位（旧榜单缓存回退，非职业分数）' : curveMode ? '# WCL 专精曲线参考分（V2 区服公开榜）' : '# WCL 职业分数（公开样本近似映射）');
  if (!res || !res.available) {
    lines.push((res && res.reason) || 'WCL 职业分数暂不可用');
    if (res && res.pending && res.job) {
      lines.push(`后台任务：已完成 ${res.job.done}/${res.job.total} 项专精曲线；状态 ${res.job.status}${res.job.waitReason ? '（' + res.job.waitReason + '）' : ''}。任务完成后整份日志的每场 Boss 战会同时显示结果；再次读取本场即可查看。`);
    }
    return lines.join('\n');
  }
  lines.push(`参考遭遇：#${res.encounter.id}「${res.encounter.name}」 · 参考区：WCL Forever ${curveMode ? (res.region || 'TW') + ' 区公开榜（锚点 rankPercent 为 WCL 全球 parse 百分位口径）' : res.region}`);
  if (legacy) {
    lines.push(`来源：本机旧版 WCL ${res.region} 区公开榜缓存（缓存于 ${fmt(res.legacyCacheFetchedAt || res.fetchedAt)}）`);
    lines.push(`回退原因：${res.legacyReason || 'WCL 公共数据暂时不可用'}`);
    lines.push('口径：WCL 暂时不可用，当前显示同职业旧榜单的历史排名参考分位（≈/低于约 X%，越高越好），不是 WCL 职业分数；DTPS 仍为旧榜单低分位参考。真实职业分数需等 WCL 恢复后手动刷新（force）才会重新匹配。');
    lines.push(`隐私：${res.displayNote || '只读取本机旧缓存，不上传本地日志。'}`);
  } else {
    lines.push(`口径：${res.source}`);
    lines.push(`隐私：${res.displayNote || '只读取公开数据，不上传本地日志。'}`);
    if (curveMode) {
      lines.push('说明：日志级任务先按本地技能构成推断职业与专精（支持本地人工校正），仅对被确认的输出专精评 DPS、治疗专精评 HPS，专精待确认、混合/双修与坦克不评本职分。整份日志的每场 Boss 战共用同一套曲线：按该专精本次需要的各场最低本地值自适应抓取所选区服公开榜（每页 100 行，最多 20 页；列表抓完即停），回查最多 9 个均匀分布公开样本的本场真实 parse rankPercent 作锚点（不足 2 个不给分），本地按值定位后分段线性插值：锚点之间为 ≈ 估计分；高于顶部锚点且顶部有真实锚点时显示 ≥ 顶部锚点分参考；低于最低有效锚点时按「0分 → 该最低有效锚点」作比例外推，显示 ≈ 近似分（低分段粗略估算，不是上限/下限，也不是官方保底分，不拿榜尾未验证值充数）；其余无法定位的情况不给分（不编造）。本次口径不抓取、不评估承伤 DTPS。近似值仅供自评，不是 WCL 官方评分。');
    } else {
      lines.push('说明：输出/治疗 = 用本地 DPS/HPS 找最接近的公开参考样本，直接采用该样本本场 WCL 实际 parse 分数（≈分数，越高越好；低于/高于样本范围时显示为上限/下限参考）。DTPS 不是 WCL 分数，仍为“DTPS 低于约 X% 同职业公开样本”（越高说明承受伤害越低）。近似值仅供自评，不是 WCL 官方评分。');
    }
  }
  if (res.frozenAt) {
    if (legacy && res.fromSnapshot) {
      lines.push(`冻结规则：复用本场已冻结匹配（${fmt(res.frozenAt)}）；之后读取/切换/重启都不会自动更新，只有手动 force=true 或界面「重新匹配」才重新匹配。`);
    } else if (legacy) {
      lines.push(`冻结规则：本场首次匹配并已冻结（${fmt(res.frozenAt)}）；之后读取/切换/重启都不会自动更新，只有手动 force=true 或界面「重新匹配」才重新匹配。`);
    } else {
      lines.push(`冻结规则：整份日志排名任务已完成并冻结（${fmt(res.frozenAt)}）；该日志所有 Boss 场次共用此结果，之后读取/切换/重启都不会自动更新，只有手动 force=true 或界面「重新匹配」才重建整份日志结果。`);
    }
  }
  if (res.refreshFailed) {
    lines.push(`手动刷新失败，继续使用已冻结结果：${res.refreshError || 'WCL 公共数据暂时不可用'}`);
  }
  for (const r of res.rows || []) {
    const cls = curveMode
      ? (r.specZh ? `${r.classId ? r.className : ''}·${r.specZh}` : (r.classId ? `${r.className}（专精待确认${r.specGuessZh ? '，倾向' + r.specGuessZh : ''}）` : '未识别职业'))
      : (r.classId ? `${r.className}${r.confidence === 'high' ? '' : r.confidence === 'medium' ? '（中置信）' : '（低置信）'}` : '未识别职业');
    const notScoredText = (reason) => ({
      tank: '坦克，不评输出/治疗分',
      'spec-unknown': '专精待确认，不评分',
      'dps-spec-nonprimary': '输出专精，仅评 DPS',
      'heal-spec-nonprimary': '治疗专精，仅评 HPS',
      'class-unknown': '职业未识别，不评分',
      'below-range': '低于锚点下限且缺少可用基数，暂不给分',
      'above-range': '高于已抓取公开榜锚点范围，不给分',
    }[reason] || '不评分');
    const cell = (c, label) => {
      if (legacy) {
        if (!c || c.percentile === null || c.percentile === undefined) return `${label}暂无历史参考分位`;
        return `${label}${c.value} → 旧榜单约 ${c.percentile}% 分位（N=${c.sampleN}）`;
      }
      if (curveMode) {
        if (!c) return `${label}—`;
        if (c.notScored) return `${label}${c.value} → ${notScoredText(c.notScoredReason)}`;
        if (c.curveMissing) return `${label}${c.value} → 专精参考曲线获取失败`;
        if (c.score === null || c.score === undefined) return `${label}${c.value} → 暂无法定位（${(c.note || '样本不足').replace(/^本地数值无法在该专精曲线上定位$/, '样本不足')}）`;
        const mark = c.edge === 'below-est' ? `≈${c.score} 分（低于锚点下限，按最低锚点比例估算）` : c.edge === 'below' ? `≤${c.score} 分（低于榜底锚点）` : c.edge === 'above' ? `≥${c.score} 分（高于顶部锚点）` : `≈${c.score} 分`;
        return `${label}${c.value} → ${mark}（专精曲线：样本 N=${c.sampleN}，锚点 N=${c.scoreSampleN}）`;
      }
      if (!c || c.score === null || c.score === undefined) return `${label}暂无实际分数映射`;
      const mark = c.edge === 'below' ? `低于 ${c.score} 分` : c.edge === 'above' ? `高于 ${c.score} 分` : `≈${c.score} 分`;
      return `${label}${c.value} → ${mark}（参照 ${c.refValue}，N=${c.scoreSampleN}）`;
    };
    const dt = curveMode ? '承伤不评估' : (r.dtps && r.dtps.lowPercent !== null && r.dtps.lowPercent !== undefined
      ? `承伤 DTPS 低于约 ${r.dtps.lowPercent}% 样本（N=${r.dtps.sampleN}）`
      : '承伤 DTPS 暂无样本');
    lines.push(`- ${r.name}｜${cls}｜输出 ${cell(r.dps, 'DPS ')}｜治疗 ${cell(r.hps, 'HPS ')}｜${dt}`);
    if (r.note) lines.push(`  - 备注：${r.note}`);
  }
  if (res.warnings && res.warnings.length) {
    lines.push('提示：');
    for (const w of res.warnings.slice(0, 10)) lines.push(`- ${w}`);
  }
  return lines.join('\n');
}
