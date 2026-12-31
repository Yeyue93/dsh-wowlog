window.__ModuleLoader__.load({
  id: 'dsh-wowlog',
  factory: function (require) {
    'use strict';
    var React = require('react');
    var h = React.createElement;
    var useState = React.useState;
    var useEffect = React.useEffect;
    var useMemo = React.useMemo;
    var useRef = React.useRef;
    var useCallback = React.useCallback;

    var NS = 'dsh-wowlog';
    var PANEL_ID = 'dsh-wowlog';
    var API = '/wowlog/api';
    var t = function (key) { return key; };

    /* ------------------------------ 工具函数 ------------------------------ */

    var METRICS = {
      damage: { key: 'damage', label: '伤害', rateLabel: 'DPS', rateKey: 'dps', totalKey: 'damage', totalLabel: '伤害总量', color: '#d0754a', abilityTitle: '团队伤害技能构成', tableLabel: '伤害排行' },
      heal: { key: 'heal', label: '治疗', rateLabel: 'HPS', rateKey: 'hps', totalKey: 'heal', totalLabel: '治疗总量', color: '#3f9e7a', abilityTitle: '团队治疗技能构成', tableLabel: '治疗排行' },
      taken: { key: 'taken', label: '承伤', rateLabel: 'DTPS', rateKey: 'dtps', totalKey: 'taken', totalLabel: '承受伤害', color: '#8a7bd8', abilityTitle: '团队承伤构成', tableLabel: '承伤排行' }
    };

    var PALETTE = ['#c79c6e', '#f58cba', '#abd473', '#69ccf0', '#ffd166', '#a335ee', '#ff7d0a', '#0070de', '#9482c9', '#00c896', '#e05c5c', '#4fc3f7'];

    function num(v) { v = Number(v); return isFinite(v) ? v : 0; }
    function fmt(v) {
      v = num(v);
      var a = Math.abs(v);
      if (a >= 1e8) return (v / 1e8).toFixed(2) + '亿';
      if (a >= 1e4) return (v / 1e4).toFixed(1) + '万';
      return String(Math.round(v));
    }
    function exact(v) { return Math.round(num(v)).toLocaleString('en-US'); }
    function pct(v) { return (Math.round(num(v) * 10) / 10).toFixed(1) + '%'; }
    function clock(sec) {
      sec = Math.max(0, Math.round(num(sec)));
      var m = Math.floor(sec / 60); var s = sec % 60;
      return m + ':' + (s < 10 ? '0' + s : s);
    }
    function clockT(sec) {
      sec = Math.max(0, Math.round(num(sec) * 10) / 10);
      var m = Math.floor(sec / 60); var s = sec - m * 60;
      return m + ':' + (s < 10 ? '0' : '') + s.toFixed(1);
    }
    function shortDur(sec) {
      sec = Math.max(0, Math.round(num(sec) * 10) / 10);
      return sec >= 60 ? clockT(sec) : sec.toFixed(1) + 's';
    }
    function splitName(full) {
      full = String(full || '未知');
      var parts = full.split('-');
      return { main: parts[0] || full, rest: parts.slice(1).join(' ') };
    }
    function colorFor(str) {
      str = String(str || '');
      var hash = 0;
      for (var i = 0; i < str.length; i++) hash = (hash * 31 + str.charCodeAt(i)) | 0;
      return PALETTE[Math.abs(hash) % PALETTE.length];
    }
    function pctOf(part, total) { return total > 0 ? Math.min(100, (part / total) * 100) : 0; }
    function errText(e) { return e && e.message ? e.message : String(e || '未知错误'); }

    function apiFetch(path, params) {
      var q = '';
      if (params) {
        var usp = new URLSearchParams();
        Object.keys(params).forEach(function (k) { if (params[k] !== undefined && params[k] !== null && params[k] !== '') usp.set(k, String(params[k])); });
        q = '?' + usp.toString();
      }
      return fetch(API + path + q, { credentials: 'same-origin', headers: { accept: 'application/json' } }).then(function (r) {
        return r.text().then(function (txt) {
          var data;
          try { data = JSON.parse(txt); } catch (e) { throw new Error(r.ok ? '响应不是有效的 JSON' : ('HTTP ' + r.status + '：' + txt.slice(0, 120))); }
          if (!r.ok || data.ok === false) throw new Error(data.error || ('HTTP ' + r.status));
          return data;
        });
      });
    }
    function apiPost(path, body) {
      return fetch(API + path, {
        method: 'POST', credentials: 'same-origin',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify(body || {})
      }).then(function (r) {
        return r.text().then(function (txt) {
          var data;
          try { data = JSON.parse(txt); } catch (e) { throw new Error(r.ok ? '响应不是有效的 JSON' : ('HTTP ' + r.status + '：' + txt.slice(0, 120))); }
          if (!r.ok || data.ok === false) throw new Error(data.error || ('HTTP ' + r.status));
          return data;
        });
      });
    }

    function readStored(key, fallback) {
      try { var v = window.localStorage.getItem(key); return v === null ? fallback : v; } catch (e) { return fallback; }
    }
    function writeStored(key, value) {
      try { if (value === '' || value === null || value === undefined) window.localStorage.removeItem(key); else window.localStorage.setItem(key, value); } catch (e) { /* ignore */ }
    }

    /* ----------------------- 技能图标与悬停说明 ----------------------- */
    // 技能元数据按需从服务端 /spell-meta 批量取（含图标 data URI），客户端只缓存已看过的技能；
    // 服务端一并发回图标，离线/内网也不依赖外部图片 CDN。

    var SPELL_META = {};        // id -> meta | null（null = 已查询但技能库没有）
    var SPELL_INFLIGHT = {};
    var SPELL_WANT = {};
    var SPELL_TIMER = null;
    var SPELL_LISTENERS = [];

    function spellChanged() {
      var ls = SPELL_LISTENERS.slice();
      for (var i = 0; i < ls.length; i++) { try { ls[i](); } catch (e) { /* ignore */ } }
    }
    function spellMetaKnown(sid) { return Object.prototype.hasOwnProperty.call(SPELL_META, sid); }
    function wantSpellMeta(ids) {
      if (!ids || !ids.length) return;
      var added = false;
      for (var i = 0; i < ids.length; i++) {
        var sid = ids[i] === null || ids[i] === undefined ? '' : String(ids[i]);
        if (!/^\d+$/.test(sid)) continue;
        if (spellMetaKnown(sid) || SPELL_INFLIGHT[sid] || SPELL_WANT[sid]) continue;
        SPELL_WANT[sid] = true; added = true;
      }
      if (added && !SPELL_TIMER) SPELL_TIMER = setTimeout(function () { SPELL_TIMER = null; flushSpellMeta(); }, 0);
    }
    function flushSpellMeta() {
      var batch = Object.keys(SPELL_WANT).slice(0, 120);
      if (!batch.length) return;
      for (var i = 0; i < batch.length; i++) { delete SPELL_WANT[batch[i]]; SPELL_INFLIGHT[batch[i]] = true; }
      apiFetch('/spell-meta', { ids: batch.join(',') }).then(function (data) {
        var got = (data && data.spells) || {};
        for (var i = 0; i < batch.length; i++) { SPELL_META[batch[i]] = got[batch[i]] || null; delete SPELL_INFLIGHT[batch[i]]; }
      }).catch(function () {
        for (var i = 0; i < batch.length; i++) { if (!spellMetaKnown(batch[i])) SPELL_META[batch[i]] = null; delete SPELL_INFLIGHT[batch[i]]; }
      }).then(function () {
        spellChanged();
        if (Object.keys(SPELL_WANT).length && !SPELL_TIMER) SPELL_TIMER = setTimeout(function () { SPELL_TIMER = null; flushSpellMeta(); }, 0);
      });
    }
    function useSpellMeta(sid) {
      var st = useState(0); var bump = st[1];
      useEffect(function () {
        var alive = true;
        var on = function () { if (alive) bump(function (x) { return x + 1; }); };
        SPELL_LISTENERS.push(on);
        if (sid && !spellMetaKnown(sid)) wantSpellMeta([sid]);
        return function () { alive = false; var i = SPELL_LISTENERS.indexOf(on); if (i >= 0) SPELL_LISTENERS.splice(i, 1); };
      }, [sid]);
      return sid && spellMetaKnown(sid) ? SPELL_META[sid] : undefined;
    }

    var SPELL_TIP = null;
    var SPELL_TIP_LISTENERS = [];
    var TIP_HIDE_T = null, TIP_SHOW_T = null;
    function setSpellTip(p) {
      SPELL_TIP = p;
      var ls = SPELL_TIP_LISTENERS.slice();
      for (var i = 0; i < ls.length; i++) { try { ls[i](); } catch (e) { /* ignore */ } }
    }
    function openSpellTip(id, name, stats, hint, rect, immediate) {
      if (TIP_SHOW_T) { clearTimeout(TIP_SHOW_T); TIP_SHOW_T = null; }
      if (TIP_HIDE_T) { clearTimeout(TIP_HIDE_T); TIP_HIDE_T = null; }
      var payload = { id: id === null || id === undefined ? '' : String(id), name: name || '', stats: stats || null, hint: hint || '', rect: rect || null };
      if (immediate) { setSpellTip(payload); return; }
      TIP_SHOW_T = setTimeout(function () { TIP_SHOW_T = null; setSpellTip(payload); }, 140);
    }
    function closeSpellTip() {
      if (TIP_SHOW_T) { clearTimeout(TIP_SHOW_T); TIP_SHOW_T = null; }
      if (SPELL_TIP) setSpellTip(null);
    }

    function SpellInline(props) {
      var sid = props.id === null || props.id === undefined ? '' : String(props.id);
      var meta = useSpellMeta(sid);
      var name = (meta && meta.n) || props.name || '';
      var focusable = !props.noFocus;
      function show(ev) {
        openSpellTip(sid, name, props.stats, props.hint, ev.currentTarget.getBoundingClientRect(), false);
      }
      function showFocus(ev) {
        openSpellTip(sid, name, props.stats, props.hint, ev.currentTarget.getBoundingClientRect(), true);
      }
      return h('span', {
        className: 'wl-spell' + (props.className ? ' ' + props.className : ''),
        tabIndex: focusable ? 0 : undefined,
        'aria-label': name + (props.hint ? '，' + props.hint : ''),
        onMouseEnter: show, onMouseLeave: closeSpellTip, onFocus: showFocus, onBlur: closeSpellTip
      },
        meta && meta.icon ? h('img', { className: 'wl-spellIcon', src: meta.icon, alt: '', draggable: false, loading: 'lazy' })
          : h('span', { className: 'wl-spellIcon is-empty', 'aria-hidden': 'true' }, '?'),
        h('span', { className: 'wl-spellName' }, name)
      );
    }

    function SpellTipLayer() {
      var st = useState(SPELL_TIP); var tip = st[0], setTip = st[1];
      var ref = useRef(null);
      var meta = useSpellMeta(tip ? tip.id : '');
      useEffect(function () {
        var on = function () { setTip(SPELL_TIP); };
        SPELL_TIP_LISTENERS.push(on);
        return function () { var i = SPELL_TIP_LISTENERS.indexOf(on); if (i >= 0) SPELL_TIP_LISTENERS.splice(i, 1); };
      }, []);
      useEffect(function () {
        function hide() { closeSpellTip(); }
        function onKey(e) { if (e.key === 'Escape') closeSpellTip(); }
        window.addEventListener('scroll', hide, true);
        window.addEventListener('resize', hide);
        window.addEventListener('keydown', onKey);
        window.addEventListener('pointerdown', hide, true);
        return function () {
          window.removeEventListener('scroll', hide, true);
          window.removeEventListener('resize', hide);
          window.removeEventListener('keydown', onKey);
          window.removeEventListener('pointerdown', hide, true);
        };
      }, []);
      useEffect(function () {
        if (!tip || !ref.current) return;
        var el = ref.current; var rect = tip.rect;
        var panel = el.getBoundingClientRect();
        var vw = window.innerWidth || 1280, vh = window.innerHeight || 720, gap = 12, pad = 8;
        var left = rect ? rect.right + gap : pad;
        if (rect && left + panel.width > vw - pad) left = rect.left - gap - panel.width;
        if (left < pad) left = pad;
        if (left + panel.width > vw - pad) left = Math.max(pad, vw - pad - panel.width);
        var top = rect ? rect.top + rect.height / 2 - panel.height / 2 : pad;
        if (top < pad) top = pad;
        if (top + panel.height > vh - pad) top = Math.max(pad, vh - pad - panel.height);
        el.style.left = Math.round(left) + 'px';
        el.style.top = Math.round(top) + 'px';
        el.style.visibility = 'visible';
      }, [tip, meta]);

      if (!tip) return null;
      var m = meta || null;
      var title = (m && m.n) || tip.name || '';
      var en = (m && m.e) || '';
      var rank = (m && m.r) || '';
      var desc = (m && m.d) || '';
      var aura = (m && m.a) || '';
      var headers = (m && m.h) || [];
      var facts = [];
      if (m) {
        if (m.lvl) facts.push(['等级', String(m.lvl)]);
        if (m.cls) facts.push(['职业', m.cls]);
        if (num(m.dur) > 0) facts.push(['持续', (num(m.dur) / 1000) + ' 秒']);
      }
      var note = null;
      if (meta === undefined && tip.id) note = h('div', { className: 'wl-tipNote' }, '正在读取技能说明…');
      else if (meta === null && tip.id) note = h('div', { className: 'wl-tipNote' }, '技能库暂无这条技能的说明（可能是物品、种族技能或脚本技能）。');
      return h('div', { ref: ref, className: 'wl-spellTip', role: 'tooltip', style: { left: 0, top: 0, visibility: 'hidden' } },
        h('div', { className: 'wl-tipHead' },
          m && m.icon ? h('img', { className: 'wl-tipIcon', src: m.icon, alt: '', width: 46, height: 46, draggable: false })
            : h('span', { className: 'wl-tipIcon is-empty' }, '?'),
          h('div', { className: 'wl-tipTitles' },
            h('div', { className: 'wl-tipName' }, title || '未知技能', rank ? h('span', { className: 'wl-tipRank' }, rank) : null),
            en && en !== title ? h('div', { className: 'wl-tipEn' }, en) : null,
            facts.length || headers.length ? h('div', { className: 'wl-tipFacts' },
              facts.map(function (f) { return h('span', { key: f[0] }, f[0] + ' ' + f[1]); }),
              headers.map(function (x, i) { return h('span', { key: 'h' + i, className: 'wl-tipFactH' }, (x || []).join(' · ')); })
            ) : null
          )
        ),
        desc ? h('div', { className: 'wl-tipDesc' }, desc) : null,
        aura ? h('div', { className: 'wl-tipAura' }, h('b', null, '光环/持续效果 '), aura) : null,
        note,
        tip.stats && tip.stats.length ? h('div', { className: 'wl-tipStats' }, tip.stats.map(function (s, i) {
          return h('div', { key: i, className: 'wl-tipStat' }, h('span', null, s[0]), h('b', null, String(s[1])));
        })) : null,
        tip.hint ? h('div', { className: 'wl-tipHint' }, tip.hint) : null,
        m ? h('div', { className: 'wl-tipFoot' }, m.z ? '说明来自无限服中文数据库 wowdb.cn · 数值与效果以游戏内实际为准' : (m.mt ? '说明由英文原文机器翻译，仅供参考 · 数值与效果以游戏内实际为准' : '说明来自 WowSims 无限服技能库（英文原文）· 数值与效果以游戏内实际为准')) : null
      );
    }

    /* ------------------------------ 样式 ------------------------------ */

    var CSS = [
      '.wl-root{--wl-bg:var(--dsw-alias-bg-base,#fbfbfc);--wl-l1:var(--dsw-alias-bg-layer-1,#f4f5f7);--wl-l2:var(--dsw-alias-bg-layer-2,#e9ebef);',
      '--wl-border:var(--dsw-alias-border-l1,rgba(15,23,42,.1));--wl-border2:var(--dsw-alias-border-l2,rgba(15,23,42,.18));',
      '--wl-text:var(--dsw-alias-label-primary,#1f2329);--wl-sub:var(--dsw-alias-label-secondary,#6b7280);--wl-brand:var(--dsw-alias-brand-primary,#4f6bff);',
      '--wl-error:var(--dsw-alias-state-error-primary,#e5484d);--wl-gold:#c9a24b;--wl-gold-soft:rgba(201,162,75,.14);--wl-red:#d2554f;--wl-green:#3f9e7a;',
      'position:relative;height:100%;min-height:0;overflow:hidden;display:flex;box-sizing:border-box;background:var(--wl-bg);color:var(--wl-text);',
      'font-family:"Segoe UI","Microsoft YaHei","PingFang SC",system-ui,-apple-system,sans-serif;font-size:13px;line-height:1.5;}',
      '.wl-root *{box-sizing:border-box;}',
      '.wl-shell{max-width:1560px;margin:0 auto;padding:16px 22px 44px;}',
      '.wl-main{flex:1 1 auto;min-width:0;height:100%;overflow:auto;container-type:inline-size;scrollbar-width:thin;}',
      '.wl-topbar{display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap;margin-bottom:6px;}',
      '.wl-brand{display:flex;align-items:center;gap:10px;min-width:0;}',
      '.wl-logo{width:36px;height:36px;border-radius:10px;display:flex;align-items:center;justify-content:center;color:#c9a24b;background:linear-gradient(145deg,rgba(201,162,75,.22),rgba(201,162,75,.05));border:1px solid rgba(201,162,75,.4);flex:0 0 36px;}',
      '.wl-brandTitle{font-family:Georgia,"Noto Serif SC","Songti SC",serif;font-size:19px;font-weight:700;letter-spacing:.4px;white-space:nowrap;}',
      '.wl-brandTag{font-size:9.5px;font-weight:700;letter-spacing:1.4px;padding:2px 6px;border-radius:4px;border:1px solid var(--wl-border2);color:var(--wl-sub);}',
      '.wl-controls{display:flex;align-items:center;gap:8px;min-width:0;flex:1;justify-content:flex-end;flex-wrap:wrap;}',
      '.wl-select{appearance:auto;max-width:min(430px,56vw);height:32px;padding:0 9px;border-radius:8px;border:1px solid var(--wl-border2);background:var(--wl-bg);color:var(--wl-text);font:inherit;font-size:12.5px;cursor:pointer;}',
      '.wl-btn{appearance:none;height:32px;padding:0 12px;border-radius:8px;border:1px solid var(--wl-border2);background:var(--wl-bg);color:var(--wl-text);font:inherit;font-size:12.5px;cursor:pointer;display:inline-flex;align-items:center;gap:6px;white-space:nowrap;transition:background .15s,border-color .15s;}',
      '.wl-btn:hover{background:var(--wl-l2);}',
      '.wl-btn:disabled{opacity:.5;cursor:default;}',
      '.wl-btn.is-primary{border-color:rgba(201,162,75,.55);background:var(--wl-gold-soft);color:var(--wl-text);}',
      '.wl-chatToggle.is-on{border-color:rgba(201,162,75,.65);background:var(--wl-gold-soft);}',
      '.wl-chatToggle.is-on:hover{background:rgba(201,162,75,.22);}',
      '.wl-btn.is-spin svg{animation:wl-spin .8s linear infinite;}',
      '@keyframes wl-spin{to{transform:rotate(360deg);}}',
      '.wl-meta{font-size:11.5px;color:var(--wl-sub);display:flex;flex-wrap:wrap;gap:4px 14px;margin:2px 0 12px;padding-left:46px;line-height:1.7;}',
      '.wl-meta b{font-weight:600;color:var(--wl-text);}',
      '.wl-hero{position:relative;border:1px solid var(--wl-border);border-radius:14px;padding:15px 18px 14px;margin-bottom:12px;overflow:hidden;background:linear-gradient(120deg,var(--wl-l1),var(--wl-bg) 58%);}',
      '.wl-hero:before{content:"";position:absolute;left:0;top:0;bottom:0;width:3px;background:linear-gradient(180deg,#c9a24b,transparent);}',
      '.wl-heroRow{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap;}',
      '.wl-fightTitle{display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:22px;font-weight:750;letter-spacing:.2px;line-height:1.25;}',
      '.wl-badge{font-size:11px;font-weight:650;padding:2px 9px;border-radius:999px;border:1px solid transparent;line-height:1.7;white-space:nowrap;}',
      '.wl-badge.is-kill{color:#2f9c77;border-color:rgba(63,158,122,.42);background:rgba(63,158,122,.12);}',
      '.wl-badge.is-fail{color:#d2554f;border-color:rgba(210,85,79,.42);background:rgba(210,85,79,.12);}',
      '.wl-badge.is-neutral{color:var(--wl-gold);border-color:rgba(201,162,75,.42);background:var(--wl-gold-soft);}',
      '.wl-fightSub{margin-top:6px;color:var(--wl-sub);font-size:12px;display:flex;flex-wrap:wrap;gap:4px 14px;}',
      '.wl-metricTabs{display:inline-flex;padding:3px;border-radius:10px;background:var(--wl-l2);gap:2px;}',
      '.wl-metricTab{appearance:none;border:0;background:transparent;color:var(--wl-sub);font:inherit;font-size:12.5px;font-weight:600;padding:5px 14px;border-radius:8px;cursor:pointer;white-space:nowrap;}',
      '.wl-metricTab:hover{color:var(--wl-text);}',
      '.wl-metricTab.is-on{background:var(--wl-bg);color:var(--wl-text);box-shadow:0 1px 3px rgba(0,0,0,.12);}',
      '.wl-segBar{display:flex;gap:6px;overflow-x:auto;padding:2px 2px 9px;margin-bottom:8px;scrollbar-width:thin;}',
      '.wl-seg{appearance:none;flex:0 0 auto;display:inline-flex;align-items:center;gap:6px;border:1px solid var(--wl-border);background:var(--wl-bg);color:var(--wl-sub);font:inherit;font-size:12px;padding:5px 10px 5px 8px;border-radius:8px;cursor:pointer;white-space:nowrap;transition:all .12s;}',
      '.wl-seg:hover{border-color:var(--wl-border2);color:var(--wl-text);}',
      '.wl-seg.is-on{border-color:rgba(201,162,75,.65);background:var(--wl-gold-soft);color:var(--wl-text);font-weight:650;}',
      '.wl-segDot{width:6px;height:6px;border-radius:50%;flex:0 0 6px;background:var(--wl-sub);}',
      '.wl-segDot.is-kill{background:#3f9e7a;}.wl-segDot.is-fail{background:#d2554f;}.wl-segDot.is-all{background:var(--wl-gold);}',
      '.wl-segTime{color:var(--wl-sub);font-variant-numeric:tabular-nums;font-weight:400;font-size:11px;}',
      '.wl-stats{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:9px;margin-bottom:12px;}',
      '.wl-stat{border:1px solid var(--wl-border);border-radius:11px;background:var(--wl-bg);padding:10px 12px 9px;min-width:0;}',
      '.wl-statL{font-size:11px;color:var(--wl-sub);letter-spacing:.3px;display:flex;align-items:center;gap:6px;}',
      '.wl-statDot{width:6px;height:6px;border-radius:50%;}',
      '.wl-statV{font-size:21px;font-weight:730;line-height:1.3;font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
      '.wl-statS{font-size:11px;color:var(--wl-sub);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-height:16px;}',
      '.wl-grid{display:grid;grid-template-columns:minmax(0,1fr) 382px;gap:12px;align-items:start;}',
      '.wl-col{display:flex;flex-direction:column;gap:12px;min-width:0;}',
      '.wl-card{border:1px solid var(--wl-border);border-radius:13px;background:var(--wl-bg);min-width:0;overflow:hidden;}',
      '.wl-cardHead{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:11px 14px 9px;flex-wrap:wrap;}',
      '.wl-cardTitle{font-size:13.5px;font-weight:700;display:flex;align-items:center;gap:7px;}',
      '.wl-cardTitle:before{content:"";width:3px;height:13px;border-radius:2px;background:var(--wl-gold);}',
      '.wl-cardNote{font-size:11px;color:var(--wl-sub);}',
      '.wl-cardBody{padding:0 14px 12px;}',
      '.wl-tableWrap{overflow-x:auto;margin:0 -2px;}',
      '.wl-table{width:100%;border-collapse:collapse;font-size:12.5px;}',
      '.wl-table th{font-size:11px;font-weight:600;color:var(--wl-sub);text-align:right;padding:6px 8px;border-bottom:1px solid var(--wl-border);white-space:nowrap;letter-spacing:.2px;}',
      '.wl-table th:first-child,.wl-table td:first-child{text-align:center;}',
      '.wl-table th.is-left,.wl-table td.is-left{text-align:left;}',
      '.wl-table td{padding:6px 8px;border-bottom:1px solid var(--wl-border);text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap;vertical-align:middle;}',
      '.wl-table tbody tr:last-child td{border-bottom:0;}',
      '.wl-row{cursor:pointer;transition:background .1s;}',
      '.wl-row:hover{background:var(--wl-l1);}',
      '.wl-row.is-sel{background:var(--wl-gold-soft);box-shadow:inset 2px 0 0 var(--wl-gold);}',
      '.wl-row:focus-visible{outline:2px solid var(--wl-gold);outline-offset:-2px;}',
      '.wl-rank{font-size:11px;color:var(--wl-sub);width:30px;}',
      '.wl-rank.is-top{color:var(--wl-gold);font-weight:700;}',
      '.wl-parse{cursor:help;min-width:78px;text-align:center!important;line-height:1.15;}',
      '.wl-parseMain{display:inline-flex;align-items:center;justify-content:center;min-width:48px;padding:2px 7px;border-radius:999px;border:1px solid color-mix(in srgb,var(--pc,#8b93a6) 42%,transparent);background:color-mix(in srgb,var(--pc,#8b93a6) 12%,transparent);color:color-mix(in srgb,var(--pc,#8b93a6) 68%,var(--wl-text));font-weight:780;font-size:12px;font-variant-numeric:tabular-nums;letter-spacing:-.2px;}',
      '.wl-parseSub{font-size:9px;color:var(--wl-sub);margin-top:2px;white-space:nowrap;opacity:.92;}',
      '.wl-parse.is-none .wl-parseMain{padding:1px 6px;background:var(--wl-l1);border-color:var(--wl-border);color:var(--wl-sub);font-weight:600;}',
      '.wl-playerCell{display:flex;align-items:center;gap:8px;min-width:176px;max-width:350px;}',
      '.wl-pDot{width:8px;height:8px;border-radius:2px;flex:0 0 8px;}',
      '.wl-specIcon{width:26px;height:26px;flex:0 0 26px;border-radius:6px;border:1.5px solid var(--cc,#8b93a6);background:var(--wl-l2);overflow:hidden;display:inline-flex;align-items:center;justify-content:center;box-shadow:0 1px 5px rgba(0,0,0,.22),0 0 0 1px rgba(0,0,0,.12);}',
      '.wl-specImg{display:block;width:100%;height:100%;object-fit:cover;}',
      '.wl-specFallback{display:flex;align-items:center;justify-content:center;width:100%;height:100%;font-size:11px;font-weight:800;color:#fff;text-shadow:0 1px 2px rgba(0,0,0,.45);}',
      '.wl-pName{font-weight:650;overflow:hidden;text-overflow:ellipsis;max-width:200px;}',
      '.wl-pRest{color:var(--wl-sub);font-size:11px;overflow:hidden;text-overflow:ellipsis;max-width:150px;}',
      '.wl-barWrap{position:relative;height:20px;min-width:118px;border-radius:5px;overflow:hidden;background:var(--wl-l1);}',
      '.wl-barBg{position:absolute;left:0;top:0;bottom:0;border-radius:5px;opacity:.40;transition:width .35s ease,opacity .15s ease;}',
      '.wl-row:hover .wl-barBg{opacity:.55;}',
      '.wl-barNum{position:absolute;inset:0;display:flex;align-items:center;justify-content:flex-end;padding:0 7px;font-weight:700;font-size:12.5px;color:var(--wl-text);}',
      '.wl-total{font-weight:600;}',
      '.wl-dim{color:var(--wl-sub);}',
      '.wl-danger{color:var(--wl-red);font-weight:650;}',
      '.wl-ok{color:var(--wl-green);font-weight:650;}',
      '.wl-more{display:block;width:100%;margin-top:7px;padding:5px;border:1px dashed var(--wl-border2);border-radius:7px;background:transparent;color:var(--wl-sub);font:inherit;font-size:11.5px;cursor:pointer;}',
      '.wl-more:hover{color:var(--wl-text);background:var(--wl-l1);}',
      '.wl-abRow{display:grid;grid-template-columns:22px minmax(110px,1.35fr) minmax(110px,2fr) 86px 54px 66px;gap:8px;align-items:center;padding:5px 0;font-size:12px;}',
      '.wl-abRank{color:var(--wl-sub);font-size:11px;text-align:center;}',
      '.wl-abName{font-weight:550;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;display:flex;align-items:center;gap:5px;min-width:0;}',
      '.wl-abNameText{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;}',
      '.wl-abCaret{flex:0 0 auto;font-size:9px;line-height:1;color:var(--wl-sub);transition:transform .15s ease,color .15s ease;}',
      '.wl-abRow.is-clickable{appearance:none;-webkit-appearance:none;width:calc(100% + 12px);margin:0 -6px;padding:5px 6px;border:0;border-radius:7px;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer;transition:background .15s ease;}',
      '.wl-abRow.is-clickable:hover{background:var(--wl-l1);}',
      '.wl-abRow.is-clickable:hover .wl-abCaret{color:var(--wl-text);}',
      '.wl-abRow.is-clickable:focus-visible{outline:2px solid var(--wl-gold);outline-offset:-2px;}',
      '.wl-abRow.is-open{background:var(--wl-l1);box-shadow:inset 2px 0 0 var(--wl-ab,#8a7bd8);}',
      '.wl-abRow.is-open .wl-abCaret{color:var(--wl-text);transform:rotate(90deg);}',
      '.wl-abSub{margin:1px 0 7px 30px;padding:8px 10px 9px;border:1px solid var(--wl-border);border-radius:8px;background:var(--wl-l1);}',
      '.wl-abSubHead{display:flex;align-items:center;justify-content:space-between;gap:4px 8px;flex-wrap:wrap;margin-bottom:6px;font-size:11px;color:var(--wl-sub);}',
      '.wl-abSubHead b{color:var(--wl-text);font-weight:650;}',
      '.wl-abVictims{display:flex;flex-direction:column;gap:1px;}',
      '.wl-abVictim{display:grid;grid-template-columns:18px minmax(120px,1.7fr) minmax(64px,1.1fr) 78px 48px 58px;gap:8px;align-items:center;padding:3px 0;font-size:11.5px;}',
      '.wl-abVRank{color:var(--wl-sub);font-size:10.5px;text-align:center;font-variant-numeric:tabular-nums;}',
      '.wl-abVName{font-weight:550;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.wl-abVTrack{height:6px;border-radius:3px;background:var(--wl-l2);overflow:hidden;}',
      '.wl-abVFill{height:100%;border-radius:3px;min-width:2px;}',
      '.wl-abVVal{text-align:right;font-weight:600;font-variant-numeric:tabular-nums;}',
      '.wl-abVPct{text-align:right;color:var(--wl-sub);font-size:10.5px;font-variant-numeric:tabular-nums;}',
      '.wl-abVHits{text-align:right;color:var(--wl-sub);font-size:10.5px;font-variant-numeric:tabular-nums;}',
      '.wl-abSubEmpty{padding:5px 0;color:var(--wl-sub);font-size:11px;}',
      '.wl-abTrack{height:8px;border-radius:4px;background:var(--wl-l1);overflow:hidden;}',
      '.wl-abFill{height:100%;border-radius:4px;min-width:2px;transition:width .35s ease;}',
      '.wl-abVal{text-align:right;font-weight:600;font-variant-numeric:tabular-nums;}',
      '.wl-abPct{text-align:right;color:var(--wl-sub);font-size:11px;font-variant-numeric:tabular-nums;}',
      '.wl-abHits{text-align:right;color:var(--wl-sub);font-size:11px;font-variant-numeric:tabular-nums;}',
      '.wl-evFilters{display:flex;gap:5px;flex-wrap:wrap;}',
      '.wl-evFilter{appearance:none;border:1px solid var(--wl-border);background:var(--wl-bg);color:var(--wl-sub);font:inherit;font-size:11.5px;padding:3px 10px;border-radius:999px;cursor:pointer;}',
      '.wl-evFilter:hover{color:var(--wl-text);border-color:var(--wl-border2);}',
      '.wl-evFilter.is-on{color:var(--wl-text);border-color:rgba(201,162,75,.6);background:var(--wl-gold-soft);font-weight:650;}',
      '.wl-evList{max-height:390px;overflow:auto;padding-right:4px;scrollbar-width:thin;}',
      '.wl-ev{display:flex;align-items:flex-start;gap:9px;padding:6px 2px;border-bottom:1px solid var(--wl-border);font-size:12px;}',
      '.wl-ev:last-child{border-bottom:0;}',
      '.wl-evTime{flex:0 0 46px;font-variant-numeric:tabular-nums;font-size:11px;color:var(--wl-sub);padding-top:1px;}',
      '.wl-evIcon{flex:0 0 20px;height:20px;border-radius:6px;display:flex;align-items:center;justify-content:center;font-size:10px;font-weight:700;color:#fff;margin-top:0;}',
      '.wl-evText{flex:1;min-width:0;word-break:break-word;}',
      '.wl-evText b{font-weight:650;}',
      '.wl-evClock{flex:0 0 auto;color:var(--wl-sub);font-size:10.5px;font-variant-numeric:tabular-nums;padding-top:2px;}',
      '.wl-empty{padding:26px 14px;text-align:center;color:var(--wl-sub);font-size:12.5px;}',
      '.wl-panel{position:sticky;top:12px;}',
      '.wl-panelInner{border:1px solid var(--wl-border);border-radius:13px;background:var(--wl-bg);overflow:hidden;}',
      '.wl-pHead{position:relative;padding:13px 14px 10px;border-bottom:1px solid var(--wl-border);background:linear-gradient(140deg,var(--wl-l1),var(--wl-bg));}',
      '.wl-pStripe{position:absolute;left:0;top:0;bottom:0;width:3px;}',
      '.wl-pTitleRow{display:flex;align-items:center;gap:8px;min-width:0;}',
      '.wl-pTitleRow .wl-pName{flex:0 1 auto;min-width:0;}',
      '.wl-pName{font-size:15.5px;font-weight:730;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.wl-pRest{font-size:11px;color:var(--wl-sub);margin-top:1px;}',
      '.wl-pRest.has-icon{padding-left:34px;}',
      '.wl-pHero{display:flex;align-items:flex-end;justify-content:space-between;gap:10px;margin-top:9px;}',
      '.wl-pHeroV{font-size:25px;font-weight:750;line-height:1.15;font-variant-numeric:tabular-nums;}',
      '.wl-pHeroL{font-size:10.5px;color:var(--wl-sub);letter-spacing:.5px;text-transform:uppercase;text-align:right;}',
      '.wl-pTabs{display:flex;gap:3px;padding:8px 12px 0;}',
      '.wl-pTab{flex:1;appearance:none;border:1px solid transparent;background:transparent;color:var(--wl-sub);font:inherit;font-size:12px;font-weight:600;padding:5px 0;border-radius:7px;cursor:pointer;}',
      '.wl-pTab:hover{color:var(--wl-text);}',
      '.wl-pTab.is-on{background:var(--wl-l1);border-color:var(--wl-border);color:var(--wl-text);}',
      '.wl-pBody{padding:10px 13px 13px;max-height:calc(100vh - 180px);overflow:auto;scrollbar-width:thin;}',
      '.wl-kpis{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px;margin:2px 0 10px;}',
      '.wl-kpi{border:1px solid var(--wl-border);border-radius:8px;background:var(--wl-l1);padding:5px 7px;min-width:0;}',
      '.wl-kpiL{font-size:10px;color:var(--wl-sub);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
      '.wl-kpiV{font-size:12.5px;font-weight:650;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-variant-numeric:tabular-nums;}',
      '.wl-subTitle{font-size:11px;font-weight:700;color:var(--wl-sub);letter-spacing:.5px;margin:11px 0 5px;display:flex;align-items:center;justify-content:space-between;gap:8px;}',
      '.wl-subTitle:first-child{margin-top:0;}',
      '.wl-spark{width:100%;height:78px;display:block;border:1px solid var(--wl-border);border-radius:8px;background:var(--wl-l1);}',
      '.wl-sparkMeta{display:flex;justify-content:space-between;font-size:10.5px;color:var(--wl-sub);margin-top:3px;font-variant-numeric:tabular-nums;}',
      '.wl-tlCard{margin-bottom:12px;}',
      '.wl-tlHeadRow{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:9px;}',
      '.wl-tlInfo{font-size:11.5px;color:var(--wl-sub);display:flex;align-items:center;gap:7px;flex-wrap:wrap;}',
      '.wl-tlInfo b{color:var(--wl-text);font-variant-numeric:tabular-nums;}',
      '.wl-tlSel{display:inline-flex;align-items:center;gap:5px;font-size:11.5px;font-weight:650;color:var(--wl-text);background:rgba(201,162,75,.16);border:1px solid rgba(201,162,75,.5);border-radius:999px;padding:2px 9px;font-variant-numeric:tabular-nums;}',
      '.wl-tlChart{position:relative;height:118px;border:1px solid var(--wl-border);border-radius:9px;background:var(--wl-l1);cursor:crosshair;touch-action:none;user-select:none;overflow:hidden;}',
      '.wl-tlChart:focus{outline:2px solid rgba(201,162,75,.6);outline-offset:1px;}',
      '.wl-tlSvg{display:block;width:100%;height:100%;pointer-events:none;}',
      '.wl-tlMask{position:absolute;top:0;bottom:0;background:rgba(15,23,42,.24);pointer-events:none;}',
      '.wl-tlSelBox{position:absolute;top:0;bottom:0;background:rgba(201,162,75,.16);border-left:1px solid rgba(201,162,75,.95);border-right:1px solid rgba(201,162,75,.95);pointer-events:none;}',
      '.wl-tlSelBox.is-drag{background:rgba(201,162,75,.24);}',
      '.wl-tlSelTxt{position:absolute;top:4px;font-size:10.5px;font-weight:650;color:var(--wl-text);background:rgba(251,251,252,.88);border:1px solid rgba(201,162,75,.45);border-radius:5px;padding:1px 6px;white-space:nowrap;pointer-events:none;font-variant-numeric:tabular-nums;}',
      '.wl-tlTicks{display:flex;justify-content:space-between;font-size:10.5px;color:var(--wl-sub);margin-top:4px;font-variant-numeric:tabular-nums;}',
      '.wl-tlMeta{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-top:6px;font-size:11px;color:var(--wl-sub);}',
      '.wl-tlLegend{display:flex;align-items:center;gap:12px;flex-wrap:wrap;}',
      '.wl-tlDot{display:inline-block;width:7px;height:7px;border-radius:2px;margin-right:4px;vertical-align:middle;}',
      '.wl-tlActions{display:flex;align-items:center;gap:6px;flex-wrap:wrap;}',
      '.wl-tlActions .wl-btn{height:25px;padding:0 9px;font-size:11.5px;}',
      '.wl-tlSelNote{font-size:11px;color:var(--wl-sub);}',
      '.wl-pAb{display:flex;flex-direction:column;gap:5px;}',
      '.wl-pAbRow{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:2px 8px;align-items:center;font-size:11.5px;}',
      '.wl-pAbName{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.wl-pAbVal{font-variant-numeric:tabular-nums;font-weight:600;font-size:11.5px;text-align:right;}',
      '.wl-pAbTrack{grid-column:1 / -1;height:5px;border-radius:3px;background:var(--wl-l1);overflow:hidden;}',
      '.wl-pAbFill{height:100%;border-radius:3px;}',
      '.wl-chips{display:flex;flex-wrap:wrap;gap:4px;}',
      '.wl-chip{font-size:11px;padding:2px 7px;border-radius:6px;background:var(--wl-l1);border:1px solid var(--wl-border);color:var(--wl-text);white-space:nowrap;}',
      '.wl-chip b{color:var(--wl-gold);font-weight:650;margin-left:3px;}',
      '.wl-auraRow{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:2px 8px;font-size:11px;margin-bottom:5px;}',
      '.wl-auraMeta{color:var(--wl-sub);font-variant-numeric:tabular-nums;}',
      '.wl-auraTrack{grid-column:1 / -1;height:4px;border-radius:2px;background:var(--wl-l1);overflow:hidden;}',
      '.wl-auraFill{height:100%;border-radius:2px;background:#3f9e7a;}',
      '.wl-auraFill.is-debuff{background:#d2554f;}',
      '.wl-targetBlock{margin-top:2px;}',
      '.wl-tgtList{display:flex;flex-direction:column;gap:8px;margin-top:2px;}',
      '.wl-tgtRow{display:flex;flex-direction:column;gap:4px;min-width:0;font-size:11.5px;}',
      '.wl-tgtTop{display:flex;align-items:baseline;gap:7px;min-width:0;}',
      '.wl-tgtName{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.wl-tgtPct{font-weight:700;font-variant-numeric:tabular-nums;color:var(--wl-text);}',
      '.wl-tgtVal{min-width:44px;text-align:right;color:var(--wl-sub);font-variant-numeric:tabular-nums;}',
      '.wl-tgtTrack{height:8px;border-radius:4px;background:var(--wl-l1);overflow:hidden;}',
      '.wl-tgtFill{height:100%;border-radius:4px;min-width:2px;transition:width .25s ease;}',
      '.wl-err{margin:12px 0;border:1px solid rgba(229,72,77,.35);background:rgba(229,72,77,.08);border-radius:11px;padding:12px 14px;color:var(--wl-error);font-size:12.5px;display:flex;gap:10px;align-items:center;justify-content:space-between;flex-wrap:wrap;}',
      '.wl-errBox{margin:40px auto;max-width:560px;text-align:center;}',
      '.wl-emptyBig{display:flex;flex-direction:column;align-items:center;gap:10px;text-align:center;padding:56px 22px;border:1px dashed var(--wl-border2);border-radius:14px;color:var(--wl-sub);margin-top:24px;}',
      '.wl-emptyBig h3{margin:0;font-size:16px;color:var(--wl-text);font-weight:700;}',
      '.wl-emptyBig p{margin:0;max-width:520px;font-size:12.5px;line-height:1.8;}',
      '.wl-emptyBig code{font-family:Consolas,"SF Mono",monospace;font-size:11.5px;padding:1px 5px;border-radius:4px;background:var(--wl-l2);color:var(--wl-text);}',
      '.wl-spinner{width:22px;height:22px;border-radius:50%;border:2.5px solid var(--wl-l2);border-top-color:var(--wl-gold);animation:wl-spin .8s linear infinite;margin:0 auto;}',
      '.wl-loading{padding:40px 10px;text-align:center;color:var(--wl-sub);font-size:12.5px;}',
      '.wl-loading .wl-spinner{margin-bottom:9px;}',
      '.wl-skel{height:12px;border-radius:6px;background:linear-gradient(90deg,var(--wl-l1),var(--wl-l2),var(--wl-l1));background-size:200% 100%;animation:wl-shimmer 1.2s linear infinite;}',
      '@keyframes wl-shimmer{to{background-position:-200% 0;}}',
      '.wl-busy{position:relative;}',
      '.wl-busy:after{content:"";position:absolute;left:0;top:0;height:2px;width:35%;background:linear-gradient(90deg,transparent,var(--wl-gold),transparent);animation:wl-progress 1s linear infinite;}',
      '@keyframes wl-progress{from{left:-35%;}to{left:100%;}}',
      '.wl-warn{font-size:11.5px;color:#b27b19;background:rgba(201,162,75,.1);border:1px solid rgba(201,162,75,.3);border-radius:8px;padding:6px 10px;margin-bottom:10px;}',
      '.wl-aiBtn{border-color:rgba(201,162,75,.55);background:var(--wl-gold-soft);gap:5px;}',
      '.wl-aiBtn svg{width:14px;height:14px;flex:0 0 auto;}',
      '.wl-aiBtn.is-on{border-color:var(--wl-gold);color:var(--wl-gold);}',
      '.wl-chatErr{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:8px 0 0;font-size:11.5px;color:#b23b35;background:rgba(229,72,77,.08);border:1px solid rgba(229,72,77,.3);border-radius:8px;padding:6px 10px;}',
      '.wl-drHeadRight{display:flex;align-items:center;gap:8px;flex-wrap:wrap;justify-content:flex-end;}',
      '.wl-drDeaths{display:flex;gap:6px;flex-wrap:wrap;padding:1px 0 10px;max-height:92px;overflow:auto;scrollbar-width:thin;}',
      '.wl-drDeath{appearance:none;display:flex;align-items:center;gap:6px;border:1px solid var(--wl-border);border-radius:8px;background:var(--wl-bg);color:var(--wl-text);font:inherit;font-size:11.5px;padding:4px 8px;cursor:pointer;white-space:nowrap;line-height:1.4;}',
      '.wl-drDeath:hover{border-color:var(--wl-border2);}',
      '.wl-drDeath.is-on{border-color:rgba(210,85,79,.55);background:rgba(210,85,79,.09);font-weight:650;}',
      '.wl-drDeath.is-feign{border-style:dashed;}',
      '.wl-drDeath.is-feign .wl-drDeathDot{background:var(--wl-gold);}',
      '.wl-drDeath.is-feign.is-on{border-color:rgba(201,162,75,.65);background:var(--wl-gold-soft);}',
      '.wl-drFeignTag{font-size:9.5px;font-weight:700;color:var(--wl-gold);border:1px solid rgba(201,162,75,.45);border-radius:4px;padding:0 4px;line-height:1.5;}',
      '.wl-badge.is-feign{color:var(--wl-gold);border-color:rgba(201,162,75,.45);background:var(--wl-gold-soft);}',
      '.wl-drDeathDot{width:6px;height:6px;border-radius:50%;background:var(--wl-red);flex:0 0 auto;}',
      '.wl-drDeathT{color:var(--wl-sub);font-variant-numeric:tabular-nums;font-size:10.5px;}',
      '.wl-drKB{display:flex;align-items:center;gap:8px;flex-wrap:wrap;border:1px solid rgba(210,85,79,.3);background:rgba(210,85,79,.07);border-radius:10px;padding:8px 11px;margin-bottom:9px;font-size:12.5px;}',
      '.wl-drKBTag{font-size:10px;font-weight:750;letter-spacing:.5px;padding:2px 6px;border-radius:4px;background:var(--wl-red);color:#fff;}',
      '.wl-drKBTag.is-heal{background:var(--wl-green);}',
      '.wl-drFeignBox{border-color:rgba(201,162,75,.42);background:var(--wl-gold-soft);}',
      '.wl-drFeignBox .wl-drKBTag{background:var(--wl-gold);color:#241c0c;}',
      '.wl-drFeignBox .wl-drKBAmount{color:var(--wl-gold);}',
      '.wl-drKBAmount{margin-left:auto;font-weight:750;font-size:15px;color:var(--wl-red);font-variant-numeric:tabular-nums;}',
      '.wl-drKBAmount.is-heal{color:var(--wl-green);}',
      '.wl-drKBSub{font-size:11px;color:var(--wl-sub);}',
      '.wl-drStats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:7px;margin-bottom:10px;}',
      '.wl-drStat{border:1px solid var(--wl-border);border-radius:8px;padding:6px 8px;background:var(--wl-l1);min-width:0;}',
      '.wl-drStatL{font-size:10.5px;color:var(--wl-sub);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
      '.wl-drStatV{font-size:14px;font-weight:700;font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
      '.wl-drStatS{font-size:10.5px;color:var(--wl-sub);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
      '.wl-drReplay{border:1px solid var(--wl-border);border-radius:10px;padding:9px 11px;background:var(--wl-l1);margin-bottom:10px;}',
      '.wl-drCtl{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:6px;}',
      '.wl-drBtn{appearance:none;height:28px;min-width:30px;padding:0 10px;border-radius:7px;border:1px solid var(--wl-border2);background:var(--wl-bg);color:var(--wl-text);font:inherit;font-size:11.5px;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:5px;white-space:nowrap;}',
      '.wl-drBtn:hover{background:var(--wl-l2);}',
      '.wl-drBtn.is-on{border-color:rgba(201,162,75,.65);background:var(--wl-gold-soft);}',
      '.wl-drStep{font-size:11px;color:var(--wl-sub);font-variant-numeric:tabular-nums;margin-left:auto;}',
      '.wl-drRange{width:100%;accent-color:var(--wl-red);height:18px;cursor:pointer;margin:0 0 3px;display:block;}',
      '.wl-drCum{font-size:11.5px;color:var(--wl-sub);display:flex;gap:3px 12px;flex-wrap:wrap;font-variant-numeric:tabular-nums;}',
      '.wl-drCum b{color:var(--wl-text);font-weight:650;}',
      '.wl-drCum .is-bad{color:var(--wl-red);}',
      '.wl-drCum .is-good{color:var(--wl-green);}',
      '.wl-drTimeline{max-height:240px;overflow:auto;border:1px solid var(--wl-border);border-radius:9px;background:var(--wl-bg);padding:3px 8px;margin-bottom:10px;scrollbar-width:thin;}',
      '.wl-drEv{display:flex;align-items:baseline;gap:7px;padding:4px 0;border-bottom:1px dashed var(--wl-border);font-size:11.5px;transition:opacity .18s;line-height:1.55;}',
      '.wl-drEv:last-child{border-bottom:0;}',
      '.wl-drEv.is-future{opacity:.3;}',
      '.wl-drEv.is-now{background:var(--wl-gold-soft);box-shadow:inset 2px 0 0 var(--wl-gold);border-radius:3px;padding-left:5px;}',
      '.wl-drEvT{flex:0 0 52px;color:var(--wl-sub);font-variant-numeric:tabular-nums;font-size:10.5px;}',
      '.wl-drEvTag{flex:0 0 auto;font-size:10px;font-weight:700;padding:1px 5px;border-radius:4px;color:#fff;line-height:1.55;}',
      '.wl-drEv.is-damage .wl-drEvTag{background:var(--wl-red);}',
      '.wl-drEv.is-heal .wl-drEvTag{background:var(--wl-green);}',
      '.wl-drEv.is-cast .wl-drEvTag{background:#3f86c9;}',
      '.wl-drEvText{flex:1;min-width:0;word-break:break-word;}',
      '.wl-drEvAmt{flex:0 0 auto;font-weight:650;font-variant-numeric:tabular-nums;}',
      '.wl-drEvAmt.is-heal{color:var(--wl-green);}',
      '.wl-drEvAmt.is-damage{color:var(--wl-red);}',
      '.wl-drDeathMark{display:flex;align-items:center;gap:8px;padding:2px 2px 6px;font-size:11.5px;font-weight:650;color:var(--wl-red);}',
      '.wl-drDeathMark:before,.wl-drDeathMark:after{content:"";height:1px;flex:1;background:rgba(210,85,79,.35);}',
      '.wl-drDeathMark.is-feign{color:var(--wl-gold);}',
      '.wl-drDeathMark.is-feign:before,.wl-drDeathMark.is-feign:after{background:rgba(201,162,75,.38);}',
      '.wl-drCols{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;margin-bottom:10px;}',
      '.wl-drSub{font-size:11px;font-weight:700;color:var(--wl-sub);letter-spacing:.4px;margin:0 0 5px;display:flex;align-items:center;justify-content:space-between;gap:8px;}',
      '.wl-drAbList{display:flex;flex-direction:column;gap:5px;}',
      '.wl-drAb{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:2px 8px;font-size:11.5px;}',
      '.wl-drAbName{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.wl-drAbVal{font-weight:600;text-align:right;font-variant-numeric:tabular-nums;font-size:11.5px;}',
      '.wl-drAbTrack{grid-column:1/-1;height:5px;border-radius:3px;background:var(--wl-l1);overflow:hidden;}',
      '.wl-drAbFill{height:100%;border-radius:3px;}',
      '.wl-drFoot{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;}',
      '.wl-drNote{font-size:10.5px;color:var(--wl-sub);line-height:1.6;max-width:640px;}',
      '.wl-cmpControls{display:flex;align-items:center;gap:7px;flex-wrap:wrap;}',
      '.wl-cmpTag{font-size:10px;font-weight:750;letter-spacing:.5px;padding:2px 7px;border-radius:5px;color:#fff;background:var(--wl-gold);white-space:nowrap;}',
      '.wl-cmpTag.is-b{background:#3f86c9;}',
      '.wl-cmpControls .wl-select{max-width:260px;height:30px;font-size:12px;}',
      '.wl-cmpSides{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin:2px 0 11px;transition:opacity .15s;}',
      '.wl-cmpSide{border:1px solid var(--wl-border);border-radius:10px;padding:9px 11px;background:var(--wl-l1);min-width:0;}',
      '.wl-cmpSide.is-b{border-color:rgba(63,134,201,.35);background:rgba(63,134,201,.06);}',
      '.wl-cmpSideTop{display:flex;align-items:center;gap:7px;margin-bottom:4px;font-size:11px;color:var(--wl-sub);}',
      '.wl-cmpSideFile{font-size:12px;font-weight:650;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;margin-bottom:2px;}',
      '.wl-cmpSideFight{display:flex;gap:3px 11px;flex-wrap:wrap;font-size:11.5px;color:var(--wl-sub);}',
      '.wl-cmpSideFight b{color:var(--wl-text);font-weight:650;}',
      '.wl-cmpSideTotal{margin-top:6px;font-size:12px;display:flex;justify-content:space-between;align-items:baseline;gap:8px;border-top:1px dashed var(--wl-border);padding-top:5px;color:var(--wl-sub);}',
      '.wl-cmpSideTotal b{font-variant-numeric:tabular-nums;font-size:14px;font-weight:730;color:var(--wl-text);}',
      '.wl-cmpTable td{padding:6px 7px;}',
      '.wl-cmpTable th{padding:6px 7px;}',
      '.wl-cmpBadge{font-size:9.5px;margin-left:5px;padding:1px 5px;border-radius:4px;border:1px solid var(--wl-border);color:var(--wl-sub);white-space:nowrap;}',
      '.wl-cmpFoot{margin-top:8px;display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;font-size:11px;color:var(--wl-sub);}',
      '.wl-chat{position:relative;flex:0 0 auto;display:flex;flex-direction:column;height:100%;min-width:0;background:var(--wl-bg);border-left:1px solid var(--wl-border);box-shadow:-10px 0 24px rgba(15,23,42,.045);}',
      '.wl-chat.is-closed{display:none!important;}',
      '.wl-chatScrim{display:none;}',
      '.wl-chatResizer{position:absolute;left:-3px;top:0;bottom:0;width:6px;cursor:col-resize;z-index:6;}',
      '.wl-chatResizer:hover,.wl-chatResizer:active{background:linear-gradient(90deg,transparent,rgba(201,162,75,.35),transparent);}',
      '.wl-chatHead{flex:0 0 auto;display:flex;align-items:center;gap:9px;padding:13px 13px 11px;border-bottom:1px solid var(--wl-border);background:linear-gradient(180deg,var(--wl-l1),var(--wl-bg));}',
      '.wl-chatAva{width:33px;height:33px;flex:0 0 33px;border-radius:10px;display:flex;align-items:center;justify-content:center;color:var(--wl-gold);background:linear-gradient(145deg,rgba(201,162,75,.22),rgba(201,162,75,.06));border:1px solid rgba(201,162,75,.38);}',
      '.wl-chatHeadText{flex:1;min-width:0;}',
      '.wl-chatName{display:flex;align-items:center;gap:6px;font-size:13.5px;font-weight:720;letter-spacing:.2px;line-height:1.25;}',
      '.wl-chatTag{font-size:9px;font-weight:700;letter-spacing:.8px;color:var(--wl-gold);background:var(--wl-gold-soft);border:1px solid rgba(201,162,75,.28);border-radius:4px;padding:1px 5px;}',
      '.wl-chatSub{display:flex;align-items:center;gap:5px;font-size:10.5px;color:var(--wl-sub);margin-top:2px;line-height:1.3;}',
      '.wl-chatDot{width:6px;height:6px;border-radius:50%;background:#3f9e7a;flex:0 0 6px;}',
      '.wl-chatDot.is-busy{background:var(--wl-gold);animation:wlChatPulse 1.1s ease-in-out infinite;}',
      '.wl-chatDot.is-off{background:#b8bcc4;}',
      '@keyframes wlChatPulse{0%,100%{opacity:.35;}50%{opacity:1;}}',
      '.wl-chatNew{appearance:none;height:27px;padding:0 8px;border-radius:7px;border:1px solid var(--wl-border2);background:var(--wl-bg);color:var(--wl-sub);font:inherit;font-size:11px;cursor:pointer;white-space:nowrap;}',
      '.wl-chatNew:hover{color:var(--wl-text);border-color:var(--wl-gold);}',
      '.wl-chatClose{appearance:none;height:27px;padding:0 8px;border-radius:7px;border:1px solid var(--wl-border2);background:var(--wl-bg);color:var(--wl-sub);font:inherit;font-size:11px;cursor:pointer;white-space:nowrap;display:inline-flex;align-items:center;gap:2px;}',
      '.wl-chatClose:hover{color:var(--wl-text);border-color:var(--wl-gold);}',
      '.wl-chatBody{flex:1 1 auto;min-height:0;overflow-y:auto;padding:14px 13px 10px;display:flex;flex-direction:column;gap:10px;scrollbar-width:thin;}',
      '.wl-chatLoading{display:flex;align-items:center;justify-content:center;gap:8px;font-size:11.5px;color:var(--wl-sub);padding:24px 0;}',
      '.wl-chatWelcome{margin:auto 0;padding:18px 4px 16px;text-align:center;}',
      '.wl-chatWelcomeIcon{width:46px;height:46px;border-radius:14px;margin:0 auto 11px;display:flex;align-items:center;justify-content:center;color:var(--wl-gold);background:linear-gradient(145deg,rgba(201,162,75,.22),rgba(201,162,75,.05));border:1px solid rgba(201,162,75,.38);}',
      '.wl-chatWelcomeTitle{font-size:15px;font-weight:720;font-family:Georgia,"Noto Serif SC","Songti SC",serif;margin-bottom:5px;}',
      '.wl-chatWelcomeText{font-size:11.8px;line-height:1.7;color:var(--wl-sub);margin:0 auto 14px;max-width:292px;text-align:left;}',
      '.wl-chatQuick{display:flex;flex-direction:column;gap:7px;}',
      '.wl-chatQuickBtn{appearance:none;text-align:left;width:100%;border:1px solid var(--wl-border);background:var(--wl-l1);color:var(--wl-text);border-radius:9px;padding:8px 10px;font:inherit;font-size:11.8px;line-height:1.45;cursor:pointer;display:flex;align-items:center;justify-content:space-between;gap:8px;transition:border-color .15s,background .15s;}',
      '.wl-chatQuickBtn:hover{border-color:rgba(201,162,75,.55);background:var(--wl-gold-soft);}',
      '.wl-chatQuickBtn:after{content:"→";color:var(--wl-gold);font-size:11px;flex:0 0 auto;}',
      '.wl-chatMsg{display:flex;flex-direction:column;gap:4px;min-width:0;max-width:94%;}',
      '.wl-chatMsg.is-user{align-self:flex-end;align-items:flex-end;}',
      '.wl-chatMsg.is-assistant{align-self:flex-start;align-items:flex-start;width:100%;max-width:100%;}',
      '.wl-chatBubble{font-size:12.6px;line-height:1.68;overflow-wrap:anywhere;word-break:break-word;}',
      '.wl-chatMsg.is-user .wl-chatBubble{background:var(--wl-gold-soft);border:1px solid rgba(201,162,75,.35);border-radius:12px 12px 4px 12px;padding:8px 11px;white-space:pre-wrap;}',
      '.wl-chatMsg.is-assistant .wl-chatBubble{width:100%;background:var(--wl-l1);border:1px solid var(--wl-border);border-radius:4px 12px 12px 12px;padding:9px 12px;}',
      '.wl-chatRole{font-size:9.5px;color:var(--wl-sub);letter-spacing:.3px;padding:0 2px;}',
      '.wl-chatTool{align-self:flex-start;display:inline-flex;align-items:center;gap:6px;max-width:100%;font-size:10.5px;color:var(--wl-sub);background:var(--wl-l1);border:1px solid var(--wl-border);border-radius:6px;padding:3px 8px;line-height:1.5;}',
      '.wl-chatTool.is-running{border-color:rgba(201,162,75,.35);color:var(--wl-text);}',
      '.wl-chatTool.is-error{color:var(--wl-red);border-color:rgba(210,85,79,.35);}',
      '.wl-chatToolName{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.wl-chatToolStatus{flex:0 0 auto;font-size:9.5px;color:var(--wl-gold);}',
      '.wl-chatCursor{display:inline-block;width:6px;height:12px;vertical-align:-1px;margin-left:2px;background:var(--wl-gold);border-radius:1px;animation:wlChatBlink .9s steps(2,start) infinite;}',
      '@keyframes wlChatBlink{to{visibility:hidden;}}',
      '.wl-mdP{margin:0 0 6px;}',
      '.wl-mdP:last-child{margin-bottom:0;}',
      '.wl-mdH{font-weight:750;font-size:13px;margin:8px 0 4px;line-height:1.45;}',
      '.wl-mdH:first-child{margin-top:0;}',
      '.wl-mdLi{display:flex;gap:6px;margin:0 0 4px;align-items:flex-start;}',
      '.wl-mdBullet{flex:0 0 auto;color:var(--wl-gold);}',
      '.wl-mdQuote{margin:0 0 6px;padding:1px 0 1px 8px;border-left:2px solid rgba(201,162,75,.55);color:var(--wl-sub);}',
      '.wl-mdHr{border:0;border-top:1px dashed var(--wl-border2);margin:7px 0;}',
      '.wl-mdCode{font-family:Consolas,"Cascadia Mono",monospace;font-size:11px;background:var(--wl-l2);border-radius:4px;padding:1px 4px;}',
      '.wl-mdPre{margin:5px 0 7px;padding:8px 9px;border-radius:7px;background:#20242b;color:#e5e7eb;font-family:Consolas,"Cascadia Mono",monospace;font-size:10.8px;line-height:1.55;overflow-x:auto;white-space:pre;}',
      '.wl-chatError{flex:0 0 auto;display:flex;align-items:flex-start;gap:7px;margin:0 12px 6px;padding:7px 9px;border-radius:8px;background:rgba(210,85,79,.09);border:1px solid rgba(210,85,79,.28);color:var(--wl-red);font-size:11.3px;line-height:1.5;}',
      '.wl-chatErrorText{flex:1;min-width:0;word-break:break-word;}',
      '.wl-chatError button{appearance:none;border:0;background:transparent;color:var(--wl-red);font:inherit;font-size:10.5px;cursor:pointer;padding:0 2px;}',
      '.wl-chatFoot{flex:0 0 auto;padding:7px 12px 12px;border-top:1px solid var(--wl-border);background:var(--wl-bg);}',
      '.wl-chatContext{display:flex;align-items:center;gap:5px;margin:0 1px 6px;font-size:10.3px;color:var(--wl-sub);line-height:1.4;}',
      '.wl-chatContextText{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;}',
      '.wl-chatComposer{border:1px solid var(--wl-border2);border-radius:11px;background:var(--wl-l1);padding:7px 8px 6px;transition:border-color .15s,box-shadow .15s;}',
      '.wl-chatComposer:focus-within{border-color:rgba(201,162,75,.65);box-shadow:0 0 0 2px rgba(201,162,75,.1);}',
      '.wl-chatInput{display:block;width:100%;min-height:36px;max-height:132px;resize:none;border:0;outline:0;background:transparent;color:var(--wl-text);font:inherit;font-size:12.4px;line-height:1.55;padding:2px 2px 4px;overflow-y:auto;scrollbar-width:thin;}',
      '.wl-chatInput::placeholder{color:var(--wl-sub);opacity:.8;}',
      '.wl-chatFootRow{display:flex;align-items:center;justify-content:space-between;gap:8px;}',
      '.wl-chatHint{font-size:10px;color:var(--wl-sub);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;}',
      '.wl-chatSend{appearance:none;flex:0 0 auto;height:27px;padding:0 10px;border-radius:7px;border:1px solid var(--wl-gold);background:var(--wl-gold);color:#fff;font:inherit;font-size:11.3px;font-weight:650;cursor:pointer;white-space:nowrap;}',
      '.wl-chatSend:hover{filter:brightness(.96);}',
      '.wl-chatSend:disabled{opacity:.45;cursor:default;filter:none;}',
      '.wl-chatSend.is-stop{background:var(--wl-bg);color:var(--wl-red);border-color:rgba(210,85,79,.45);}',
      '.wl-wclCard{margin-bottom:12px;position:relative;}',
      '.wl-wclHead{padding-bottom:8px;}',
      '.wl-wclTitleWrap{display:flex;align-items:center;gap:7px;flex-wrap:wrap;min-width:0;}',
      '.wl-wclBeta{font-size:9.5px;font-weight:750;letter-spacing:.6px;color:var(--wl-gold);border:1px solid rgba(201,162,75,.45);background:var(--wl-gold-soft);border-radius:4px;padding:1px 5px;line-height:1.4;}',
      '.wl-wclTag,.wl-wclRegion{font-size:10.5px;color:var(--wl-sub);white-space:nowrap;}',
      '.wl-wclRefresh{height:28px;font-size:11.5px;padding:0 9px;}',
      '.wl-wclRefresh svg{width:12px;height:12px;}',
      '.wl-wclSubline{padding:0 14px 8px;font-size:11px;color:var(--wl-sub);line-height:1.6;}',
      '.wl-wclWrap{margin:0 14px;}',
      '.wl-wclTable{min-width:760px;}',
      '.wl-wclTable th{padding:7px 10px;vertical-align:bottom;}',
      '.wl-wclTable td{padding:9px 10px;vertical-align:middle;}',
      '.wl-wclThRank{width:34px;text-align:center!important;}',
      '.wl-wclThHint{display:block;font-size:9.5px;font-weight:400;opacity:.72;margin-top:1px;}',
      '.wl-wclRank{width:34px;color:var(--wl-sub);font-size:11.5px;}',
      '.wl-wclRank.is-top{color:var(--wl-gold);font-weight:700;}',
      '.wl-wclRow:hover{background:var(--wl-l1);}',
      '.wl-wclPlayer{min-width:212px;}',
      '.wl-wclPlayer .wl-pDot{flex:0 0 8px;border-radius:50%;margin-top:3px;align-self:flex-start;}',
      '.wl-wclNameWrap{min-width:0;}',
      '.wl-wclNameLine{display:flex;align-items:center;gap:6px;flex-wrap:wrap;}',
      '.wl-wclName{font-weight:650;font-size:12.5px;white-space:nowrap;}',
      '.wl-wclClass{display:inline-flex;align-items:center;gap:4px;font-size:11px;color:var(--wl-sub);white-space:nowrap;}',
      '.wl-wclClass i{width:6px;height:6px;border-radius:50%;display:inline-block;}',
      '.wl-wclConf{font-size:9.5px;padding:1px 4px;border-radius:4px;border:1px solid var(--wl-border);color:var(--wl-sub);line-height:1.4;white-space:nowrap;}',
      '.wl-wclConf.is-low{color:#b86b2f;border-color:rgba(201,162,75,.45);background:var(--wl-gold-soft);}',
      '.wl-wclRest{font-size:10.5px;color:var(--wl-sub);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:236px;margin-top:1px;}',
      '.wl-wclCell{min-width:132px;}',
      '.wl-wclCell.is-focus{background:var(--wl-gold-soft);}',
      '.wl-wclPct{font-weight:700;font-size:12.5px;text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap;}',
      '.wl-wclBar{height:4px;border-radius:2px;background:var(--wl-l2);margin:4px 0 3px;overflow:hidden;min-width:96px;}',
      '.wl-wclBar i{display:block;height:100%;border-radius:2px;}',
      '.wl-wclBar i.is-dps{background:#d0754a;}.wl-wclBar i.is-hps{background:#3f9e7a;}.wl-wclBar i.is-dtps{background:#8a7bd8;}',
      '.wl-wclCellSub{font-size:10px;color:var(--wl-sub);text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums;}',
      '.wl-wclCell.is-nd .wl-wclPct{color:var(--wl-sub);font-weight:500;}',
      '.wl-wclFoot{display:flex;flex-direction:column;gap:3px;padding:8px 14px 11px;border-top:1px solid var(--wl-border);margin-top:2px;font-size:10.5px;color:var(--wl-sub);line-height:1.55;}',
      '.wl-wclWarn{padding:0 14px 10px;font-size:10.5px;color:var(--wl-sub);line-height:1.5;}',
      '.wl-wclNotice{display:flex;align-items:flex-start;gap:8px;padding:8px 14px 13px;color:var(--wl-sub);font-size:12px;line-height:1.6;}',
      '.wl-wclNoticeDot{width:6px;height:6px;border-radius:50%;flex:0 0 6px;background:var(--wl-gold);margin-top:7px;}',
      '.wl-wclFallback{display:flex;align-items:flex-start;gap:8px;margin:0 14px 11px;padding:8px 11px;border:1px solid rgba(201,162,75,.45);border-radius:9px;background:var(--wl-gold-soft);font-size:11.5px;line-height:1.65;color:var(--wl-text);}',
      '.wl-wclFallback b{font-weight:650;}',
      '.wl-wclFrozen{display:flex;align-items:flex-start;gap:7px;padding:0 14px 9px;font-size:11px;line-height:1.55;color:var(--wl-sub);}',
      '.wl-wclFreezeDot{width:6px;height:6px;border-radius:50%;flex:0 0 6px;background:#3f9e7a;margin-top:6px;}',
      '.wl-wclRefreshFail{margin:0 14px 10px;padding:7px 10px;border:1px solid rgba(201,90,60,.35);border-radius:8px;background:rgba(201,90,60,.07);font-size:11.5px;line-height:1.6;color:#b84a2f;}',
      '.wl-wclTag.is-frozen{border-color:rgba(63,158,122,.45);color:#2f7d5e;background:rgba(63,158,122,.08);}',
      '.wl-wclTag.is-legacy{border-color:rgba(201,162,75,.55);color:#9a6a18;background:var(--wl-gold-soft);}',
      '.wl-wclLoading{display:flex;align-items:flex-start;gap:10px;padding:8px 14px 14px;}',
      '.wl-wclLoadingTitle{font-size:12.5px;font-weight:600;}',
      '.wl-wclLoadingSub{margin-top:3px;font-size:11px;color:var(--wl-sub);line-height:1.65;max-width:780px;}',
      '.wl-wclUnavailable{padding:4px 14px 14px;}',
      '.wl-wclUNTitle{font-size:12.5px;font-weight:650;margin-bottom:3px;}',
      '.wl-wclUNMsg{font-size:12px;color:var(--wl-sub);line-height:1.6;}',
      '.wl-wclUNHint{margin-top:6px;font-size:11px;color:var(--wl-sub);line-height:1.65;word-break:break-all;}',
      '.wl-wclUNHint code{font-family:Consolas,"Cascadia Mono",monospace;font-size:10.5px;background:var(--wl-l2);padding:1px 4px;border-radius:4px;}',
      '.wl-wclErr{margin:0 14px 12px;}',
      '.wl-wclUpdating{display:flex;align-items:center;gap:8px;padding:0 14px 11px;font-size:11px;color:var(--wl-sub);}',
      '.wl-viewNav{display:flex;align-items:center;gap:4px;margin:0 0 12px;padding:4px;border:1px solid var(--wl-border);border-radius:11px;background:var(--wl-l1);width:max-content;max-width:100%;box-sizing:border-box;}',
      '.wl-viewBar{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin:0 0 12px;}',
      '.wl-viewBar .wl-viewNav{margin:0;}',
      '.wl-viewTab{appearance:none;border:1px solid transparent;background:transparent;color:var(--wl-sub);font:inherit;font-size:12.5px;font-weight:600;padding:7px 14px;border-radius:8px;cursor:pointer;display:inline-flex;align-items:center;gap:6px;white-space:nowrap;transition:background .15s,color .15s,border-color .15s;}',
      '.wl-viewTab:hover{color:var(--wl-text);background:var(--wl-bg);}',
      '.wl-viewTab.is-on{color:var(--wl-text);background:var(--wl-bg);border-color:var(--wl-border2);box-shadow:0 1px 3px rgba(15,23,42,.07);}',
      '.wl-viewTab svg{width:14px;height:14px;flex:0 0 14px;}',
      '.wl-viewNew{font-size:8.5px;font-weight:800;letter-spacing:.7px;color:var(--wl-gold);border:1px solid rgba(201,162,75,.4);border-radius:4px;padding:0 4px;line-height:1.55;background:var(--wl-gold-soft);}',
      '.wl-viewHint{margin-left:8px;font-size:11px;color:var(--wl-sub);padding-right:6px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;}',
      '.wl-ovw{display:flex;flex-direction:column;gap:11px;padding-bottom:6px;}',
      '.wl-ovwHero{position:relative;overflow:hidden;border:1px solid var(--wl-border);border-radius:16px;padding:21px 24px 19px;background:linear-gradient(118deg,color-mix(in srgb,var(--wl-gold) 10%,var(--wl-bg)) 0%,var(--wl-bg) 48%,rgba(74,122,190,.07) 100%);}',
      '.wl-ovwHero::after{content:"";position:absolute;right:-62px;top:-78px;width:230px;height:230px;border-radius:50%;border:1px solid rgba(201,162,75,.19);pointer-events:none;}',
      '.wl-ovwHeroTop{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;flex-wrap:wrap;position:relative;z-index:1;}',
      '.wl-ovwHeroMain{min-width:0;flex:1 1 320px;}',
      '.wl-ovwEyebrow{display:flex;align-items:center;gap:7px;font-size:9.5px;font-weight:750;letter-spacing:1.3px;color:var(--wl-gold);margin-bottom:8px;}',
      '.wl-ovwEyebrow::before{content:"";width:18px;height:2px;border-radius:2px;background:var(--wl-gold);flex:0 0 18px;}',
      '.wl-ovwTitle{display:flex;align-items:center;gap:9px;flex-wrap:wrap;font-size:25px;font-weight:760;letter-spacing:-.3px;line-height:1.25;margin:0;color:var(--wl-text);}',
      '.wl-ovwBeta{font-size:9.5px;font-weight:750;letter-spacing:.8px;color:var(--wl-gold);border:1px solid rgba(201,162,75,.45);background:var(--wl-gold-soft);border-radius:5px;padding:2px 6px;line-height:1.35;}',
      '.wl-ovwDesc{margin:9px 0 0;font-size:12.5px;line-height:1.75;color:var(--wl-sub);max-width:830px;}',
      '.wl-ovwMeta{display:flex;align-items:center;gap:6px 7px;flex-wrap:wrap;margin-top:13px;}',
      '.wl-ovwChip{display:inline-flex;align-items:center;gap:5px;padding:3px 8px;border:1px solid var(--wl-border);border-radius:6px;background:color-mix(in srgb,var(--wl-bg) 72%,transparent);font-size:10.5px;line-height:1.6;color:var(--wl-sub);white-space:nowrap;}',
      '.wl-ovwChip b{color:var(--wl-text);font-weight:650;}',
      '.wl-ovwChip.is-live{color:#2f8f6b;border-color:rgba(63,158,122,.32);background:rgba(63,158,122,.06);}',
      '.wl-ovwChipDot{width:5px;height:5px;border-radius:50%;background:#3f9e7a;flex:0 0 5px;}',
      '.wl-ovwHeroActions{display:flex;align-items:center;gap:8px;flex:0 0 auto;position:relative;z-index:1;}',
      '.wl-ovwRefresh{height:31px;font-size:11.5px;padding:0 11px;gap:5px;}',
      '.wl-ovwRefresh svg{width:12px;height:12px;}',
      '.wl-ovwStats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;}',
      '.wl-ovwStat{position:relative;overflow:hidden;border:1px solid var(--wl-border);border-radius:12px;background:var(--wl-bg);padding:13px 15px 12px;}',
      '.wl-ovwStat::before{content:"";position:absolute;left:15px;top:0;width:28px;height:2.5px;border-radius:0 0 3px 3px;background:var(--ovw-accent,var(--wl-gold));opacity:.9;}',
      '.wl-ovwStatL{display:flex;align-items:center;gap:6px;font-size:10.5px;font-weight:600;letter-spacing:.35px;color:var(--wl-sub);}',
      '.wl-ovwStatDot{width:6px;height:6px;border-radius:50%;background:var(--ovw-accent,var(--wl-gold));flex:0 0 6px;}',
      '.wl-ovwStatV{display:flex;align-items:baseline;gap:6px;margin-top:7px;font-size:25px;font-weight:760;line-height:1.15;color:var(--wl-text);font-variant-numeric:tabular-nums;white-space:nowrap;}',
      '.wl-ovwStatV small{font-size:11px;font-weight:550;color:var(--wl-sub);letter-spacing:0;}',
      '.wl-ovwStatS{margin-top:5px;font-size:10.5px;line-height:1.55;color:var(--wl-sub);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.wl-ovwToolbar{display:flex;align-items:center;justify-content:space-between;gap:9px 14px;flex-wrap:wrap;padding:2px 1px;}',
      '.wl-ovwFilter{display:flex;align-items:center;gap:4px;flex-wrap:wrap;}',
      '.wl-ovwToolLabel{font-size:10px;font-weight:650;letter-spacing:.7px;color:var(--wl-sub);margin-right:4px;text-transform:uppercase;}',
      '.wl-ovwSeg{appearance:none;border:1px solid transparent;background:transparent;color:var(--wl-sub);font:inherit;font-size:11.5px;font-weight:550;padding:5px 9px;border-radius:7px;cursor:pointer;display:inline-flex;align-items:center;gap:5px;white-space:nowrap;}',
      '.wl-ovwSeg:hover{color:var(--wl-text);background:var(--wl-l1);}',
      '.wl-ovwSeg.is-on{color:var(--wl-text);background:var(--wl-bg);border-color:var(--wl-border2);box-shadow:0 1px 2px rgba(15,23,42,.06);font-weight:650;}',
      '.wl-ovwSegN{font-size:9.5px;color:var(--wl-sub);font-variant-numeric:tabular-nums;}',
      '.wl-ovwSegDot{width:6px;height:6px;border-radius:50%;flex:0 0 6px;}',
      '.wl-ovwPillGroup{display:inline-flex;align-items:center;gap:3px;padding:3px;border:1px solid var(--wl-border);border-radius:9px;background:var(--wl-l1);max-width:100%;}',
      '.wl-ovwBoard{border-radius:13px;}',
      '.wl-ovwGroup + .wl-ovwGroup{border-top:1px solid var(--wl-border);}',
      '.wl-ovwGroupHead{display:flex;align-items:center;justify-content:space-between;gap:8px 16px;flex-wrap:wrap;padding:14px 17px 12px;}',
      '.wl-ovwGroupTitle{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0;}',
      '.wl-ovwRoleBar{width:3px;height:17px;border-radius:2px;background:var(--ovw-accent,var(--wl-gold));flex:0 0 3px;}',
      '.wl-ovwGroupName{font-size:14.5px;font-weight:700;letter-spacing:-.1px;color:var(--wl-text);}',
      '.wl-ovwMetricTag{font-size:10px;font-weight:700;letter-spacing:.45px;padding:2px 6px;border-radius:5px;color:var(--ovw-accent,var(--wl-gold));background:color-mix(in srgb,var(--ovw-accent,var(--wl-gold)) 9%,transparent);border:1px solid color-mix(in srgb,var(--ovw-accent,var(--wl-gold)) 25%,transparent);line-height:1.5;}',
      '.wl-ovwGroupCount{font-size:11px;color:var(--wl-sub);font-weight:500;}',
      '.wl-ovwGroupMeta{font-size:10.5px;color:var(--wl-sub);line-height:1.6;display:flex;align-items:center;gap:5px 10px;flex-wrap:wrap;}',
      '.wl-ovwGroupMeta b{color:var(--wl-text);font-weight:650;font-variant-numeric:tabular-nums;}',
      '.wl-ovwScroll{overflow-x:auto;overscroll-behavior-x:contain;scrollbar-width:thin;}',
      '.wl-ovwSwipe{display:none;font-size:10px;line-height:1.6;color:var(--wl-sub);padding:7px 12px 0;text-align:right;}',
      '.wl-ovwTable{width:100%;border-collapse:separate;border-spacing:0;font-variant-numeric:tabular-nums;table-layout:fixed;}',
      '.wl-ovwTable th,.wl-ovwTable td{box-sizing:border-box;}',
      '.wl-ovwTable thead th{background:var(--wl-l1);border-top:1px solid var(--wl-border);border-bottom:1px solid var(--wl-border);padding:9px 7px 8px;vertical-align:middle;text-align:center;font-weight:500;color:var(--wl-sub);}',
      '.wl-ovwCorner{width:158px;text-align:left!important;padding-left:17px!important;position:sticky;left:0;z-index:4;background:var(--wl-l1)!important;box-shadow:1px 0 0 var(--wl-border);}',
      '.wl-ovwCorner span{display:block;font-size:9.5px;font-weight:650;letter-spacing:.8px;color:var(--wl-sub);}',
      '.wl-ovwCorner small{display:block;font-size:9.5px;font-weight:400;color:var(--wl-sub);opacity:.78;margin-top:2px;}',
      '.wl-ovwCol{width:96px;min-width:96px;}',
      '.wl-ovwColHead{display:flex;flex-direction:column;align-items:center;gap:3px;min-width:0;}',
      '.wl-ovwColTop{display:flex;align-items:center;justify-content:center;gap:4px;flex-wrap:wrap;line-height:1.4;}',
      '.wl-ovwColNo{font-size:9.5px;font-weight:650;letter-spacing:.2px;color:var(--wl-sub);font-variant-numeric:tabular-nums;}',
      '.wl-ovwRes{display:inline-flex;align-items:center;gap:3px;font-size:9.5px;font-weight:650;line-height:1.4;white-space:nowrap;}',
      '.wl-ovwRes::before{content:"";width:4px;height:4px;border-radius:50%;background:currentColor;flex:0 0 4px;}',
      '.wl-ovwRes.is-kill{color:#2f8f6b;}',
      '.wl-ovwRes.is-fail{color:#c0544c;}',
      '.wl-ovwRes.is-neutral{color:var(--wl-sub);}',
      '.wl-ovwBossName{font-size:11.5px;font-weight:650;line-height:1.4;color:var(--wl-text);max-width:100%;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;word-break:break-word;}',
      '.wl-ovwColSub{font-size:9.5px;line-height:1.45;color:var(--wl-sub);white-space:nowrap;}',
      '.wl-ovwAvgTh{width:92px;text-align:right!important;padding-right:13px!important;position:sticky;right:0;z-index:4;background:var(--wl-l1)!important;box-shadow:-1px 0 0 var(--wl-border);}',
      '.wl-ovwAvgTh b{display:block;font-size:10.5px;font-weight:650;color:var(--wl-text);}',
      '.wl-ovwAvgTh small{display:block;font-size:9px;font-weight:400;color:var(--wl-sub);margin-top:1px;white-space:nowrap;}',
      '.wl-ovwTable tbody td{padding:8px 7px;vertical-align:middle;text-align:center;border-bottom:1px solid var(--wl-border);}',
      '.wl-ovwTable tbody tr:last-child td{border-bottom:0;}',
      '.wl-ovwRow{transition:background .12s;}',
      '.wl-ovwRow:hover{background:var(--wl-l1);}',
      '.wl-ovwRow td.wl-ovwPlayerCol{text-align:left;padding:8px 9px 8px 13px;position:sticky;left:0;z-index:3;background:var(--wl-bg);box-shadow:1px 0 0 var(--wl-border);transition:background .12s;}',
      '.wl-ovwRow:hover td.wl-ovwPlayerCol{background:var(--wl-l1);}',
      '.wl-ovwPlayer{display:flex;align-items:center;gap:7px;min-width:0;}',
      '.wl-ovwRank{font-size:10px;font-weight:600;color:var(--wl-sub);width:16px;flex:0 0 16px;text-align:right;font-variant-numeric:tabular-nums;}',
      '.wl-ovwRank.is-top{color:var(--wl-gold);font-weight:750;}',
      '.wl-ovwClassDot{width:7px;height:7px;border-radius:50%;flex:0 0 7px;box-shadow:0 0 0 2px color-mix(in srgb,var(--cd,var(--wl-gold)) 18%,transparent);background:var(--cd,var(--wl-gold));}',
      '.wl-ovwPlayerTxt{min-width:0;flex:1 1 auto;}',
      '.wl-ovwPlayerName{font-size:12.5px;font-weight:650;line-height:1.35;color:var(--wl-text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.wl-ovwPlayerSpec{display:flex;align-items:center;gap:4px;font-size:9.8px;line-height:1.45;color:var(--wl-sub);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:1px;}',
      '.wl-ovwOverride{font-size:8px;font-weight:700;letter-spacing:.2px;padding:0 3px;border-radius:3px;border:1px solid rgba(201,162,75,.38);color:var(--wl-gold);flex:0 0 auto;}',
      '.wl-ovwCellS{display:inline-flex;align-items:center;justify-content:center;min-width:54px;padding:3px 5px;border-radius:7px;border:1px solid color-mix(in srgb,var(--pc,var(--wl-gold)) 26%,transparent);background:color-mix(in srgb,var(--pc,var(--wl-gold)) 10%,transparent);color:var(--pc,var(--wl-gold));font-size:12px;font-weight:720;line-height:1.45;white-space:nowrap;font-variant-numeric:tabular-nums;}',
      '.wl-ovwCellS.is-bounded{font-weight:660;}',
      '.wl-ovwNoCell{display:inline-block;font-size:10px;line-height:1.5;color:var(--wl-sub);background:var(--wl-l1);border:1px solid var(--wl-border);border-radius:5px;padding:1px 5px;white-space:nowrap;}',
      '.wl-ovwAbsent{color:var(--wl-sub);opacity:.46;font-size:12px;user-select:none;}',
      '.wl-ovwRow td.wl-ovwAvgTd{text-align:right;padding:8px 13px 8px 8px;position:sticky;right:0;z-index:2;background:var(--wl-bg);box-shadow:-1px 0 0 var(--wl-border);transition:background .12s;}',
      '.wl-ovwRow:hover td.wl-ovwAvgTd{background:var(--wl-l1);}',
      '.wl-ovwAvgVal{display:block;font-size:13.5px;font-weight:740;line-height:1.4;color:var(--avc,var(--wl-text));white-space:nowrap;}',
      '.wl-ovwAvgN{display:block;font-size:9px;font-weight:400;color:var(--wl-sub);line-height:1.5;margin-top:1px;white-space:nowrap;}',
      '.wl-ovwFoot{display:flex;align-items:flex-start;gap:7px;font-size:10.5px;line-height:1.7;color:var(--wl-sub);padding:2px 3px 0;}',
      '.wl-ovwFootMark{width:5px;height:5px;border-radius:50%;background:var(--wl-gold);flex:0 0 5px;margin-top:7px;opacity:.8;}',
      '.wl-ovwFoot b{color:var(--wl-text);font-weight:650;}',
      '.wl-ovwState{display:flex;align-items:flex-start;gap:12px;padding:19px 20px;}',
      '.wl-ovwStateBody{flex:1 1 auto;min-width:0;}',
      '.wl-ovwStateTitle{font-size:13.5px;font-weight:700;color:var(--wl-text);line-height:1.5;}',
      '.wl-ovwStateMsg{font-size:12px;line-height:1.75;color:var(--wl-sub);margin-top:4px;word-break:break-word;}',
      '.wl-ovwStateHint{font-size:10.5px;line-height:1.7;color:var(--wl-sub);margin-top:7px;}',
      '.wl-ovwProgWrap{display:flex;align-items:center;gap:10px;margin-top:11px;max-width:560px;}',
      '.wl-ovwProg{flex:1 1 auto;height:6px;border-radius:99px;background:var(--wl-l2);overflow:hidden;}',
      '.wl-ovwProgFill{height:100%;border-radius:99px;background:linear-gradient(90deg,var(--wl-gold),#e2bd70);transition:width .35s ease;}',
      '.wl-ovwProgTxt{font-size:10.5px;font-weight:650;color:var(--wl-text);font-variant-numeric:tabular-nums;white-space:nowrap;}',
      '.wl-ovwStateActions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:11px;}',
      '.wl-ovwStateIcon{width:32px;height:32px;border-radius:9px;border:1px solid var(--wl-border);background:var(--wl-l1);display:inline-flex;align-items:center;justify-content:center;flex:0 0 32px;color:var(--wl-gold);}',
      '.wl-ovwStateIcon svg{width:16px;height:16px;}',
      '@container (max-width:980px){.wl-ovwStats{grid-template-columns:repeat(2,minmax(0,1fr));}}',
      '@container (max-width:720px){.wl-ovwHero{padding:17px 16px 16px;border-radius:14px;}.wl-ovwTitle{font-size:22px;}.wl-ovwGroupHead{padding:12px 13px 10px;}.wl-viewHint{display:none;}.wl-ovwStats{gap:8px;}.wl-ovwStat{padding:11px 12px 10px;}.wl-ovwStatV{font-size:22px;}.wl-ovwSwipe{display:block;}}',
      '@media(max-width:560px){.wl-ovwHeroActions{width:100%;}.wl-ovwRefresh{width:100%;justify-content:center;}.wl-viewTab{padding:7px 10px;}.wl-ovwSeg{padding:5px 7px;}.wl-ovwStats{grid-template-columns:repeat(2,minmax(0,1fr));}}',
      '@media(max-width:560px){.wl-cmpSides{grid-template-columns:minmax(0,1fr);}.wl-drCols{grid-template-columns:minmax(0,1fr);}.wl-drStats{grid-template-columns:repeat(2,minmax(0,1fr));}.wl-cmpControls{width:100%;}.wl-cmpControls .wl-select{max-width:100%;flex:1 1 160px;}}',
      '@media(max-width:1180px){.wl-grid{grid-template-columns:minmax(0,1fr) 344px;}.wl-stats{grid-template-columns:repeat(3,minmax(0,1fr));}}',
      '@media(max-width:960px){.wl-grid{grid-template-columns:minmax(0,1fr);}.wl-panel{position:static;}.wl-pBody{max-height:none;}.wl-abRow{grid-template-columns:22px minmax(90px,1.3fr) minmax(90px,2fr) 78px 48px;}.wl-abHits{display:none;}.wl-abSub{margin-left:0;}.wl-abVictim{grid-template-columns:18px minmax(96px,1.6fr) minmax(52px,1fr) 72px 44px;}.wl-abVHits{display:none;}}',
      '@media(max-width:620px){.wl-shell{padding:12px 12px 34px;}.wl-meta{padding-left:0;}.wl-stats{grid-template-columns:repeat(2,minmax(0,1fr));}.wl-fightTitle{font-size:18px;}}',
      '@container (max-width:1050px){.wl-grid{grid-template-columns:minmax(0,1fr);}.wl-panel{position:static;}.wl-pBody{max-height:none;}.wl-abRow{grid-template-columns:22px minmax(90px,1.3fr) minmax(90px,2fr) 78px 48px;}.wl-abHits{display:none;}.wl-stats{grid-template-columns:repeat(3,minmax(0,1fr));}.wl-abSub{margin-left:0;}.wl-abVictim{grid-template-columns:18px minmax(96px,1.6fr) minmax(52px,1fr) 72px 44px;}.wl-abVHits{display:none;}}',
      '@container (max-width:660px){.wl-stats{grid-template-columns:repeat(2,minmax(0,1fr));}.wl-drCols{grid-template-columns:minmax(0,1fr);}.wl-drStats{grid-template-columns:repeat(2,minmax(0,1fr));}.wl-abRow{grid-template-columns:20px minmax(72px,1.35fr) minmax(36px,1.3fr) 70px 40px;gap:6px;}.wl-abSub{margin-left:0;padding:8px 8px 7px;}.wl-abVictim{grid-template-columns:16px minmax(78px,1.6fr) minmax(36px,.9fr) 60px 38px;gap:6px;font-size:11px;}}',
      '@container (max-width:980px){.wl-topbar{flex-direction:column;align-items:stretch;gap:9px;}.wl-controls{width:100%;justify-content:flex-start;}.wl-select{flex:1 1 240px;max-width:100%;}.wl-brandTitle{font-size:18px;}}',
      '@media(max-width:980px){.wl-chatScrim{display:block;position:absolute;inset:0;z-index:29;border:0;padding:0;background:rgba(15,23,42,.28);backdrop-filter:blur(2px);cursor:default;}.wl-chat{position:absolute;top:0;right:0;bottom:0;width:min(440px,100%)!important;height:100%;min-height:0;z-index:30;border-left:1px solid var(--wl-border);box-shadow:-18px 0 48px rgba(15,23,42,.18);}.wl-chatResizer{display:none;}.wl-chatBody{min-height:120px;}}',
      '.wl-manualToggle.is-on{border-color:rgba(201,162,75,.65);background:var(--wl-gold-soft);}',
      '.wl-manualPanel{margin:8px 0 10px;padding:12px 14px;border:1px solid var(--wl-border);border-radius:12px;background:var(--wl-l1);display:flex;flex-direction:column;gap:9px;}',
      '.wl-manualHead{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;}',
      '.wl-manualTitle{font-size:13px;font-weight:700;}',
      '.wl-manualHint{font-size:11.5px;color:var(--wl-sub);line-height:1.55;margin-top:2px;}',
      '.wl-manualClose{appearance:none;border:0;background:transparent;color:var(--wl-sub);font:inherit;font-size:12px;cursor:pointer;padding:2px 5px;border-radius:6px;white-space:nowrap;}',
      '.wl-manualClose:hover{color:var(--wl-text);background:var(--wl-l2);}',
      '.wl-manualForm{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}',
      '.wl-manualInput{flex:1 1 320px;min-width:0;height:32px;padding:0 10px;border-radius:8px;border:1px solid var(--wl-border2);background:var(--wl-bg);color:var(--wl-text);font:inherit;font-size:12px;outline:none;}',
      '.wl-manualInput:focus{border-color:rgba(201,162,75,.7);box-shadow:0 0 0 2px rgba(201,162,75,.14);}',
      '.wl-manualInput:disabled{opacity:.6;}',
      '.wl-manualErr{padding:7px 9px;border-radius:8px;border:1px solid rgba(224,92,92,.4);background:rgba(224,92,92,.08);color:var(--wl-red);font-size:12px;line-height:1.5;overflow-wrap:anywhere;}',
      '.wl-manualList{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:11.5px;color:var(--wl-sub);line-height:1.8;}',
      '.wl-manualChip{display:inline-flex;align-items:center;gap:2px;max-width:100%;padding:2px 3px 2px 8px;border:1px solid var(--wl-border);border-radius:999px;background:var(--wl-bg);color:var(--wl-text);}',
      '.wl-manualChip.is-missing{border-color:rgba(224,92,92,.4);color:var(--wl-red);}',
      '.wl-manualChipName{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:260px;}',
      '.wl-manualChip button{appearance:none;border:0;background:transparent;color:var(--wl-sub);font:inherit;font-size:11px;cursor:pointer;padding:2px 5px;border-radius:999px;}',
      '.wl-manualChip button:hover{color:var(--wl-red);background:var(--wl-l2);}',
      '@media(max-width:640px){.wl-manualPanel{padding:11px;}.wl-manualChipName{max-width:160px;}.wl-manualInput{flex-basis:100%;}}',
      '.wl-spell{display:inline-flex;align-items:center;gap:5px;min-width:0;max-width:100%;border-radius:4px;outline:none;cursor:default;}',
      '.wl-spell:hover .wl-spellName,.wl-spell:focus-visible .wl-spellName{text-decoration:underline dotted;text-underline-offset:3px;}',
      '.wl-spell:focus-visible{box-shadow:0 0 0 2px rgba(201,162,75,.55);}',
      '.wl-spellIcon{width:18px;height:18px;flex:0 0 18px;border-radius:4px;border:1px solid rgba(0,0,0,.55);box-shadow:inset 0 0 0 1px rgba(0,0,0,.3);object-fit:cover;background:#14110d;display:block;}',
      '.wl-spellIcon.is-empty{display:inline-flex;align-items:center;justify-content:center;font-size:10px;font-weight:700;line-height:1;color:var(--wl-sub,#6b7280);}',
      '.wl-spellName{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.wl-abName .wl-spell,.wl-pAbName .wl-spell{min-width:0;flex:1 1 auto;}',
      '.wl-abName .wl-spellIcon,.wl-pAbName .wl-spellIcon{width:16px;height:16px;flex-basis:16px;}',
      '.wl-pAbName{display:inline-flex;min-width:0;max-width:100%;}',
      '.wl-chip .wl-spellIcon{width:14px;height:14px;flex-basis:14px;border-radius:3px;}',
      '.wl-chip .wl-spell{max-width:170px;gap:4px;}',
      '.wl-drAbName .wl-spellIcon{width:15px;height:15px;flex-basis:15px;border-radius:3px;}',
      '.wl-spellTip{position:fixed;z-index:99999;width:330px;max-width:calc(100vw - 16px);max-height:calc(100vh - 16px);overflow:auto;pointer-events:none;background:var(--wl-bg,#fbfbfc);color:var(--wl-text,#1f2329);border:1px solid var(--wl-border2,rgba(15,23,42,.18));border-radius:10px;box-shadow:0 14px 40px rgba(0,0,0,.32);padding:10px 12px;font-size:12px;line-height:1.55;text-align:left;}',
      '.wl-tipHead{display:flex;gap:10px;align-items:flex-start;}',
      '.wl-tipIcon{width:46px;height:46px;flex:0 0 46px;border-radius:6px;border:1px solid rgba(0,0,0,.6);object-fit:cover;background:#14110d;display:block;}',
      '.wl-tipIcon.is-empty{display:flex;align-items:center;justify-content:center;font-weight:700;font-size:18px;color:var(--wl-sub,#6b7280);}',
      '.wl-tipTitles{min-width:0;flex:1 1 auto;}',
      '.wl-tipName{font-size:14px;font-weight:700;color:var(--wl-gold,#c9a24b);line-height:1.35;word-break:break-word;}',
      '.wl-tipRank{font-weight:500;font-size:11px;color:var(--wl-sub,#6b7280);margin-left:6px;}',
      '.wl-tipEn{font-size:11px;color:var(--wl-sub,#6b7280);font-style:italic;word-break:break-word;}',
      '.wl-tipFacts{display:flex;flex-wrap:wrap;gap:2px 10px;margin-top:4px;font-size:11px;color:var(--wl-sub,#6b7280);}',
      '.wl-tipDesc{margin-top:8px;padding-top:8px;border-top:1px solid var(--wl-border,rgba(15,23,42,.1));white-space:pre-wrap;word-break:break-word;}',
      '.wl-tipAura{margin-top:6px;padding-top:6px;border-top:1px dashed var(--wl-border,rgba(15,23,42,.1));color:var(--wl-sub,#6b7280);font-size:11.5px;line-height:1.5;white-space:pre-wrap;word-break:break-word;}',
      '.wl-tipAura b{color:var(--wl-text,#1f2329);font-weight:600;}',
      '.wl-tipStats{margin-top:8px;padding-top:7px;border-top:1px solid var(--wl-border,rgba(15,23,42,.1));display:grid;grid-template-columns:auto 1fr;gap:2px 10px;font-size:11.5px;}',
      '.wl-tipStat{display:contents;}',
      '.wl-tipStat span{color:var(--wl-sub,#6b7280);white-space:nowrap;}',
      '.wl-tipStat b{font-weight:600;text-align:right;white-space:normal;word-break:break-word;}',
      '.wl-tipHint{margin-top:6px;font-size:11px;color:var(--wl-sub,#6b7280);}',
      '.wl-tipNote{margin-top:6px;font-size:11.5px;color:var(--wl-sub,#6b7280);}',
      '.wl-tipFoot{margin-top:8px;padding-top:6px;border-top:1px solid var(--wl-border,rgba(15,23,42,.1));font-size:10.5px;color:var(--wl-sub,#6b7280);line-height:1.45;}',
      '.wl-focusPicker{display:flex;flex-direction:column;gap:8px;margin-top:12px;padding-top:11px;border-top:1px solid var(--wl-border);min-width:0;}',
      '.wl-focusRow{display:flex;align-items:center;gap:8px 12px;min-width:0;flex-wrap:wrap;}',
      '.wl-focusLabel{flex:0 0 auto;font-size:12px;font-weight:700;color:var(--wl-gold,#c9a24b);letter-spacing:.5px;white-space:nowrap;}',
      '.wl-focusKinds{display:inline-flex;align-items:center;gap:2px;padding:3px;border-radius:9px;background:var(--wl-l2);flex:0 0 auto;}',
      '.wl-focusKind{appearance:none;border:0;background:transparent;color:var(--wl-sub);font:inherit;font-size:12px;font-weight:600;line-height:1.35;padding:5px 12px;border-radius:7px;cursor:pointer;display:inline-flex;align-items:center;gap:6px;white-space:nowrap;transition:background .12s,color .12s;}',
      '.wl-focusKind:hover{color:var(--wl-text);}',
      '.wl-focusKind:disabled{opacity:.42;cursor:default;color:var(--wl-sub);}',
      '.wl-focusKind:focus-visible,.wl-focusOption:focus-visible{outline:2px solid var(--wl-gold);outline-offset:1px;}',
      '.wl-focusKind.is-on{background:var(--wl-gold-soft);color:var(--wl-gold);box-shadow:inset 0 0 0 1px rgba(201,162,75,.42);}',
      '.wl-focusKindCount{font-size:10.5px;font-weight:500;opacity:.82;font-variant-numeric:tabular-nums;}',
      '.wl-focusHint{font-size:11.5px;line-height:1.45;color:var(--wl-sub);min-width:0;margin-left:auto;}',
      '.wl-focusChoices{display:flex;align-items:stretch;gap:6px;min-width:0;overflow-x:auto;padding:1px 1px 5px;scrollbar-width:thin;scroll-snap-type:x proximity;}',
      '.wl-focusOption{appearance:none;flex:0 0 auto;max-width:290px;display:flex;align-items:center;gap:7px;padding:6px 10px;border-radius:9px;border:1px solid var(--wl-border);background:var(--wl-bg);color:var(--wl-text);font:inherit;text-align:left;cursor:pointer;scroll-snap-align:start;transition:border-color .12s,background .12s,box-shadow .12s;}',
      '.wl-focusOption:hover{border-color:var(--wl-border2);background:var(--wl-l2);}',
      '.wl-focusOption.is-on{border-color:rgba(201,162,75,.72);background:var(--wl-gold-soft);box-shadow:inset 0 0 0 1px rgba(201,162,75,.16);}',
      '.wl-focusDot{width:7px;height:7px;border-radius:50%;flex:0 0 7px;}',
      '.wl-focusOptBody{display:flex;flex-direction:column;gap:1px;min-width:0;}',
      '.wl-focusOptName{display:flex;align-items:center;gap:5px;font-size:12px;font-weight:650;line-height:1.4;white-space:nowrap;}',
      '.wl-focusOptMain{max-width:158px;overflow:hidden;text-overflow:ellipsis;}',
      '.wl-focusOptRest{max-width:104px;overflow:hidden;text-overflow:ellipsis;font-weight:500;font-size:10.5px;color:var(--wl-sub);}',
      '.wl-focusOptSub{font-size:10.5px;line-height:1.35;color:var(--wl-sub);white-space:nowrap;font-variant-numeric:tabular-nums;overflow:hidden;text-overflow:ellipsis;}',
      '.wl-focusOptSub b{color:var(--wl-text);font-weight:650;}',
      '.wl-focusPlaceholder{font-size:11.5px;line-height:1.6;color:var(--wl-sub);padding:2px 0;min-height:22px;}',
      '.wl-focusSelectWrap{display:flex;align-items:center;gap:8px 10px;flex-wrap:wrap;min-width:0;max-width:100%;}',
      '.wl-focusSelect{appearance:auto;min-width:min(300px,100%);max-width:100%;height:34px;padding:4px 28px 4px 10px;border-radius:9px;border:1px solid var(--wl-border);background:var(--wl-bg);color:var(--wl-text);font:inherit;font-size:12.5px;font-weight:600;line-height:1.4;cursor:pointer;}',
      '.wl-focusSelect:hover{border-color:var(--wl-border2);}',
      '.wl-focusSelect:focus-visible{outline:2px solid var(--wl-gold);outline-offset:1px;}',
      '.wl-focusSelectMeta{font-size:11px;line-height:1.45;color:var(--wl-sub);font-variant-numeric:tabular-nums;}',
      '.wl-focusSelectMeta b{color:var(--wl-text);font-weight:650;}',
      '@container (max-width:720px){.wl-focusHint{margin-left:0;flex:1 1 100%;}.wl-focusOption{padding:6px 9px;}.wl-focusKind{padding:5px 10px;}.wl-focusSelectWrap{width:100%;}.wl-focusSelect{width:100%;min-width:0;}}',
      '.wl-focusEmpty{display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;min-height:210px;padding:40px 18px;box-sizing:border-box;}',
      '.wl-focusEmptyMark{font-size:28px;line-height:1;margin-bottom:12px;color:var(--wl-gold,#c9a24b);opacity:.9;}',
      '.wl-focusEmptyTitle{font-size:18px;font-weight:700;color:var(--wl-text,#e8eaed);}',
      '.wl-focusEmptyDetail{margin-top:8px;max-width:560px;font-size:12.5px;line-height:1.6;color:var(--wl-sub,#8b93a6);}',
    ].join('\n');

    function ensureStyle() {
      try {
        var s = document.getElementById('dsh-wowlog-style');
        if (!s) {
          s = document.createElement('style');
          s.id = 'dsh-wowlog-style';
          document.head.appendChild(s);
        }
        if (s.textContent === CSS) return;
        s.textContent = CSS;
      } catch (e) { /* ignore */ }
    }

    /* ------------------------------ 小图标 ------------------------------ */

    function LogoIcon() {
      return h('svg', { width: 21, height: 21, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('path', { d: 'M4 20V11' }), h('path', { d: 'M9.4 20V5.5' }), h('path', { d: 'M14.8 20V12.5' }), h('path', { d: 'M20.2 20V8' }),
        h('path', { d: 'M3 20.5h18' }),
        h('path', { d: 'M3.8 6.6 8.4 2.8l2.1 4.1-3.4 2.4z', fill: 'currentColor', fillOpacity: .25 }),
        h('path', { d: 'M15.6 5.8 19 2l2.2 3.8-3.2 2.6z', fill: 'currentColor', fillOpacity: .25 })
      );
    }
    function RefreshIcon() {
      return h('svg', { width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('path', { d: 'M21 12a9 9 0 1 1-2.6-6.4' }), h('path', { d: 'M21 3v6h-6' })
      );
    }

    /* ------------------------------ 子组件 ------------------------------ */

    function MetricTabs(props) {
      return h('div', { className: 'wl-metricTabs', role: 'tablist', 'aria-label': '排行指标' },
        ['damage', 'heal', 'taken'].map(function (k) {
          return h('button', { key: k, type: 'button', role: 'tab', 'aria-selected': props.value === k, className: 'wl-metricTab' + (props.value === k ? ' is-on' : ''), onClick: function () { props.onChange(k); } }, METRICS[k].label);
        })
      );
    }

    function SegmentChips(props) {
      var segs = props.segments || [];
      return h('div', { className: 'wl-segBar', role: 'tablist', 'aria-label': '战斗分段' },
        segs.map(function (s) {
          var on = String(props.value) === String(s.id);
          var cls = !s.isEncounter ? 'is-all' : s.success === 1 ? 'is-kill' : 'is-fail';
          return h('button', {
            key: s.id, type: 'button', role: 'tab', 'aria-selected': on, title: s.isEncounter ? (s.name + ' · ' + (s.success === 1 ? '击杀' : '失败') + ' · ' + clock(s.durationSec)) : '全部记录（未按首领战拆分）',
            className: 'wl-seg' + (on ? ' is-on' : ''), onClick: function () { props.onChange(String(s.id)); }
          },
            h('span', { className: 'wl-segDot ' + cls }),
            h('span', null, s.isEncounter ? s.name : '全部记录'),
            s.isEncounter ? h('span', { className: 'wl-segTime' }, clock(s.durationSec)) : null
          );
        })
      );
    }

    function StatCards(props) {
      var s = props.summary, seg = s.seg, tot = s.totals || {}, dur = Math.max(seg.durationSec || 1, 0.001);
      var win = s.window && s.window.active ? s.window : null;
      if (win) dur = Math.max(num(win.durationSec), 0.001);
      var overhealPct = tot.totalHeal > 0 ? (num(tot.overheal) / (num(tot.totalHeal) + num(tot.overheal))) * 100 : 0;
      var focus = s.focus || { kind: 'all' };
      var cards = focus.kind === 'enemy' ? (function () {
        var rows = s.rows || [];
        var hits = 0, crits = 0;
        rows.forEach(function (r) { hits += num(r.hits); crits += num(r.crits); });
        return [
          win ? { label: '选区时长', dot: '#c9a24b', v: shortDur(win.durationSec), sub: '整场 ' + clock(seg.durationSec) + ' · 比率按选区时长' }
            : { label: '战斗时长', dot: '#c9a24b', v: clock(seg.durationSec), sub: '敌方目标承伤视角' },
          { label: '目标受到伤害', dot: '#d0754a', v: fmt(tot.totalDamage), sub: 'DPS ' + fmt(num(tot.totalDamage) / dur) + ' · 有效伤害' },
          { label: '出手来源', dot: '#5aa8d8', v: rows.length + ' 人', sub: '友方玩家 · 宠物归主人' },
          { label: '有效命中', dot: '#8a7bd8', v: exact(hits), sub: '暴击 ' + pct(hits > 0 ? (crits / hits) * 100 : 0) },
          { label: '承伤技能', dot: '#b58a5a', v: (s.abilities && s.abilities.damage ? s.abilities.damage.length : 0) + ' 项', sub: '按该目标受到的有效伤害归集' },
        ];
      })() : focus.kind === 'friend' ? [
        win ? { label: '选区时长', dot: '#c9a24b', v: shortDur(win.durationSec), sub: '整场 ' + clock(seg.durationSec) + ' · 比率按选区时长' }
          : { label: '战斗时长', dot: '#c9a24b', v: clock(seg.durationSec), sub: '个人视角 · ' + focus.label },
        { label: '个人伤害', dot: '#d0754a', v: fmt(tot.totalDamage), sub: 'DPS ' + fmt(num(tot.totalDamage) / dur) },
        { label: '个人治疗', dot: '#3f9e7a', v: fmt(tot.totalHeal), sub: 'HPS ' + fmt(num(tot.totalHeal) / dur) + ' · 过量 ' + pct(overhealPct) },
        { label: '个人承伤', dot: '#8a7bd8', v: fmt(tot.totalTaken), sub: 'DTPS ' + fmt(num(tot.totalTaken) / dur) },
        { label: '阵亡 / 假死', dot: '#d2554f', v: String(tot.deaths || 0) + ' / ' + String(tot.feignDeaths || 0), sub: '阵亡 ' + String(tot.deaths || 0) + ' 次 · 假死 ' + String(tot.feignDeaths || 0) + ' 次（不计阵亡）' },
      ] : [
        win
          ? { label: '选区时长', dot: '#c9a24b', v: shortDur(win.durationSec), sub: '整场 ' + clock(seg.durationSec) + ' · 比率按选区时长' }
          : { label: '战斗时长', dot: '#c9a24b', v: clock(seg.durationSec), sub: seg.isEncounter ? ('团队 ' + (seg.groupSize || '--') + ' 人 · 难度 ' + (seg.difficulty || '--')) : '全部记录总时长' },
        { label: '总伤害', dot: '#d0754a', v: fmt(tot.totalDamage), sub: '团队 DPS ' + fmt(num(tot.totalDamage) / dur) },
        { label: '总治疗', dot: '#3f9e7a', v: fmt(tot.totalHeal), sub: 'HPS ' + fmt(num(tot.totalHeal) / dur) + ' · 过量 ' + pct(overhealPct) },
        { label: '团队承伤', dot: '#8a7bd8', v: fmt(tot.totalTaken), sub: 'DTPS ' + fmt(num(tot.totalTaken) / dur) },
        { label: '阵亡', dot: '#d2554f', v: String(tot.deaths || 0), sub: '人次' + (win ? (' · 选区活跃 ' + (s.rows || []).length + ' 人') : seg.isEncounter ? ' · 有效输出 ' + (s.rows || []).length + ' 人' : ' · 全部记录') }
      ];
      return h('div', { className: 'wl-stats' }, cards.map(function (c) {
        return h('div', { key: c.label, className: 'wl-stat' },
          h('div', { className: 'wl-statL' }, h('span', { className: 'wl-statDot', style: { background: c.dot } }), c.label),
          h('div', { className: 'wl-statV' }, c.v),
          h('div', { className: 'wl-statS' }, c.sub)
        );
      }));
    }

    function FocusPicker(props) {
      var s = props.summary || {}, f = s.focus || { kind: 'all', key: 'all', label: '全部来源' };
      var opts = s.sourceOptions || { friends: [], enemies: [] };
      var metric = METRICS[props.metric] || METRICS.damage;
      var friends = (opts.friends || []).slice().sort(function (a, b) {
        return num(b[metric.totalKey]) - num(a[metric.totalKey]) || String(a.name).localeCompare(String(b.name), 'zh-CN');
      });
      var enemies = (opts.enemies || []).slice();
      var kind = f.kind === 'friend' || f.kind === 'enemy' ? f.kind : 'all';
      var profiles = s.profiles || {};
      var teamTotal = friends.reduce(function (n, o) { return n + num(o[metric.totalKey]); }, 0);
      var inWindow = !!(s.window && s.window.active);
      var hint = kind === 'friend' ? ('只看 ' + f.label + ' 本人 · 个人面板保留在右侧')
        : kind === 'enemy' ? (metric.key === 'damage' ? ('只看「' + f.label + '」受到的友方有效伤害' + (num(f.instances) > 1 ? ' · 同名 ' + f.instances + ' 个目标实例已合并' : '')) : (f.label + ' · 仅支持伤害页，切治疗/承伤会明确显示无数据参考'))
          : ('仅限当前单场 Boss 战 · 友方 ' + friends.length + ' 人 · 敌方 ' + enemies.length + ' 组（同名已合并）');
      function chooseKind(k) {
        if (typeof props.onChange !== 'function') return;
        if (k === 'all') { if (kind !== 'all') props.onChange('all'); return; }
        var list = k === 'friend' ? friends : enemies;
        if (!list.length) return;
        if (kind !== k) props.onChange(k + ':' + encodeURIComponent(list[0].key));
      }
      function kindButton(k, label, count) {
        var on = kind === k;
        return h('button', {
          key: k, type: 'button', role: 'tab', 'aria-selected': on, disabled: k !== 'all' && count === 0,
          className: 'wl-focusKind' + (on ? ' is-on' : ''),
          title: k === 'all' ? '返回全部来源（全团 / 全场）' : k === 'friend' ? '切换友方视角，在下一行选择本场具体玩家' : '切换敌方视角，在下拉菜单中选择当前首领战的具体目标（同名怪合并）',
          onClick: function () { chooseKind(k); }
        }, label, k === 'all' ? null : h('span', { className: 'wl-focusKindCount' }, String(count)));
      }
      var choices;
      if (kind === 'friend') {
        choices = friends.length ? friends.map(function (o) {
          var on = f.kind === 'friend' && f.key === o.key;
          var prof = profiles[o.key] || null;
          var cc = prof && prof.className ? classColorFor(prof.className) : colorFor(o.key);
          var n = splitName(o.name);
          var val = num(o[metric.totalKey]);
          var share = teamTotal > 0 ? (val / teamTotal) * 100 : 0;
          return h('button', {
            key: 'friend:' + o.key, type: 'button', 'aria-pressed': on,
            className: 'wl-focusOption' + (on ? ' is-on' : ''),
            title: '友方 · ' + o.name + ' · ' + metric.label + ' ' + exact(val) + (prof && prof.className ? ' · ' + prof.className : ''),
            'aria-label': '友方 ' + o.name + '，' + metric.label + ' ' + exact(val),
            onClick: function () { if (typeof props.onChange === 'function') props.onChange('friend:' + encodeURIComponent(o.key)); }
          },
            h('span', { className: 'wl-focusDot', style: { background: cc } }),
            h('span', { className: 'wl-focusOptBody' },
              h('span', { className: 'wl-focusOptName' },
                h('span', { className: 'wl-focusOptMain' }, n.main),
                n.rest ? h('span', { className: 'wl-focusOptRest' }, n.rest) : null
              ),
              h('span', { className: 'wl-focusOptSub' }, h('b', null, fmt(val)), ' ' + (metric.key === 'heal' ? '治疗' : metric.key === 'taken' ? '承伤' : '伤害') + ' · ' + metric.rateLabel + ' ' + fmt(num(o[metric.rateKey])) + ' · 占比 ' + pct(share))
            )
          );
        }) : h('div', { className: 'wl-focusPlaceholder' }, '本场没有可选的友方玩家。');
      } else if (kind === 'enemy') {
        choices = enemies.length ? (function () {
          var selected = null;
          enemies.forEach(function (o) {
            if (!selected && f.kind === 'enemy' && (f.key === o.key || o.name === f.label)) selected = o;
          });
          if (!selected && kind === 'enemy') selected = enemies[0];
          return h('div', { className: 'wl-focusSelectWrap' },
            h('select', {
              id: 'dsh-wowlog-focus-select', className: 'wl-focusSelect', 'aria-label': '选择本场敌方目标',
              value: selected ? selected.key : '',
              onChange: function (e) {
                var val = e && e.target ? e.target.value : '';
                if (val && typeof props.onChange === 'function') props.onChange('enemy:' + encodeURIComponent(val));
              }
            },
              enemies.map(function (o) {
                var instances = Math.max(1, num(o.instances) || 1);
                return h('option', { key: o.key, value: o.key },
                  o.name + ' (' + instances + ') · ' + (inWindow ? '整场受到伤害 ' : '受到伤害 ') + exact(o.total) + ' · ' + (inWindow ? '整场占比 ' : '占比 ') + pct(num(o.share))
                );
              })
            ),
            selected ? h('span', { className: 'wl-focusSelectMeta' },
              (inWindow ? '整场统计 · ' : ''),
              '同名目标实例 ', h('b', null, String(Math.max(1, num(selected.instances) || 1)) + ' 个'),
              ' · 有效伤害合计 ', h('b', null, exact(selected.total)),
              ' · 命中 ', h('b', null, exact(num(selected.hits)))
            ) : null
          );
        })() : h('div', { className: 'wl-focusPlaceholder' }, '本场没有可选的敌方目标：没有归到具体敌人身上的友方有效伤害。');
      } else {
        choices = h('div', { className: 'wl-focusPlaceholder' }, '上面选择「友方」可挑本场任意玩家看个人数据；选择「敌方」可按目标查看它受到的伤害（同名怪合并）。');
      }
      return h('div', { className: 'wl-focusPicker' },
        h('div', { className: 'wl-focusRow' },
          h('span', { className: 'wl-focusLabel' }, '战斗来源'),
          h('div', { className: 'wl-focusKinds', role: 'tablist', 'aria-label': '选择全部、友方或敌方' },
            kindButton('all', '全部', null),
            kindButton('friend', '友方', friends.length),
            kindButton('enemy', '敌方', enemies.length)
          ),
          h('span', { className: 'wl-focusHint' }, hint)
        ),
        h('div', { className: 'wl-focusRow wl-focusChoices', role: 'group', 'aria-label': kind === 'friend' ? '选择本场友方玩家' : kind === 'enemy' ? '选择本场敌方目标' : '来源选择提示' }, choices)
      );
    }

    function FocusRankingCard(props) {
      var s = props.summary || {}, f = s.focus || { kind: 'all' }, rows = s.rows || [];
      var metric = METRICS[props.metric] || METRICS.damage;
      var enemy = f.kind === 'enemy';
      var profiles = s.profiles || {};
      var total = enemy ? num((s.totals || {}).totalDamage) : 0;
      if (!enemy) rows.forEach(function (r) { total += num(r[metric.totalKey]); });
      var maxRate = rows.reduce(function (m, r) { return Math.max(m, num(r[metric.rateKey])); }, 0) || 1;
      var cols = enemy ? ['玩家', 'DPS', '对目标伤害', '占比', '暴击', '命中次数', '最高单击']
        : metric.key === 'heal' ? ['玩家', 'HPS', '治疗总量', '占比', '过量治疗', '暴击', '死亡', '驱散']
          : metric.key === 'taken' ? ['玩家', 'DTPS', '承伤总量', '占比', '死亡', '打断']
            : ['玩家', 'DPS', '伤害总量', '占比', '暴击', '最高一击', '死亡', '打断'];
      var title = enemy ? ('对「' + f.label + '」造成伤害的来源') : ('个人数据 · ' + f.label);
      var note = enemy ? ('共 ' + rows.length + ' 名友方来源 · 目标合计 ' + fmt(total) + ' · 占比按目标承伤计算 · 点击来源可查看其整场个人详情')
        : ('仅统计该玩家本人 · ' + metric.label + '按当前' + (s.window && s.window.active ? '选区' : '战斗段') + '计算');
      return h('div', { className: 'wl-card' },
        h('div', { className: 'wl-cardHead' },
          h('div', { className: 'wl-cardTitle' }, title),
          h('div', { className: 'wl-cardNote' }, note)
        ),
        h('div', { className: 'wl-cardBody' },
          h('div', { className: 'wl-tableWrap' },
            h('table', { className: 'wl-table' },
              h('thead', null, h('tr', null, cols.map(function (c, i) { return h('th', { key: c + i, className: i === 0 ? 'is-left' : '' }, c); }))),
              h('tbody', null, rows.map(function (r, i) {
                var prof = r.profile || profiles[r.guid] || null;
                var cc = prof && prof.className ? classColorFor(prof.className) : colorFor(r.guid);
                var n = splitName(r.name);
                var nameTip = r.name + (prof && prof.className ? ' · ' + prof.className : '');
                var cells = [h('td', { key: 'player', className: 'is-left' }, h('div', { className: 'wl-playerCell' },
                  h('span', { className: 'wl-pDot', style: { background: cc } }),
                  h('span', { className: 'wl-pName', title: nameTip, style: { color: 'color-mix(in srgb, ' + cc + ' 74%, var(--wl-text))' } }, n.main),
                  n.rest ? h('span', { className: 'wl-pRest', title: nameTip, style: { color: 'color-mix(in srgb, ' + cc + ' 52%, var(--wl-sub))' } }, n.rest) : null
                ))];
                cells.push(h('td', { key: 'rate' }, h('div', { className: 'wl-barWrap' },
                  h('div', { className: 'wl-barBg', style: { width: Math.max(2, pctOf(num(r[metric.rateKey]), maxRate)) + '%', background: cc } }),
                  h('span', { className: 'wl-barNum' }, exact(num(r[metric.rateKey])))
                )));
                cells.push(h('td', { key: 'total' }, h('span', { className: 'wl-total' }, exact(num(r[metric.totalKey])))));
                cells.push(h('td', { key: 'share', className: 'wl-dim' }, pct(enemy ? num(r.pct) : pctOf(num(r[metric.totalKey]), total))));
                if (enemy) {
                  cells.push(h('td', { key: 'crit', className: 'wl-dim' }, pct(r.critPct)));
                  cells.push(h('td', { key: 'hits', className: 'wl-dim' }, exact(r.hits)));
                  cells.push(h('td', { key: 'max', className: 'wl-dim' }, exact(r.maxHit)));
                } else if (metric.key === 'heal') {
                  cells.push(h('td', { key: 'over', className: 'wl-dim' }, fmt(r.overheal)));
                  cells.push(h('td', { key: 'crit', className: 'wl-dim' }, pct(r.critPct)));
                  cells.push(h('td', { key: 'death', className: num(r.deaths) > 0 ? 'wl-danger' : 'wl-dim' }, String(r.deaths || 0)));
                  cells.push(h('td', { key: 'disp', className: num(r.dispels) > 0 ? '' : 'wl-dim' }, String(r.dispels || 0)));
                } else if (metric.key === 'taken') {
                  cells.push(h('td', { key: 'death', className: num(r.deaths) > 0 ? 'wl-danger' : 'wl-dim' }, String(r.deaths || 0)));
                  cells.push(h('td', { key: 'int', className: num(r.interrupts) > 0 ? '' : 'wl-dim' }, String(r.interrupts || 0)));
                } else {
                  cells.push(h('td', { key: 'crit', className: 'wl-dim' }, pct(r.critPct)));
                  cells.push(h('td', { key: 'max', className: 'wl-dim' }, exact(r.maxHit)));
                  cells.push(h('td', { key: 'death', className: num(r.deaths) > 0 ? 'wl-danger' : 'wl-dim' }, String(r.deaths || 0)));
                  cells.push(h('td', { key: 'int', className: num(r.interrupts) > 0 ? '' : 'wl-dim' }, String(r.interrupts || 0)));
                }
                var pick = function () { if (r.guid && typeof props.onSelect === 'function') props.onSelect(r.guid); };
                return h('tr', { key: r.guid || i, className: 'wl-row' + (props.selectedGuid === r.guid ? ' is-sel' : ''), tabIndex: 0, style: { cursor: 'pointer' }, onClick: pick, onKeyDown: function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); } } }, cells);
              }))
            )
          )
        )
      );
    }

    function SpecBadge(props) {
      var sp = props.spec || null, color = props.color || '#8b93a6';
      var src = sp && sp.icon ? SPEC_ICON_DATA[sp.icon] : '';
      return h('span', { className: 'wl-specIcon', style: { '--cc': color }, title: props.title || '' },
        src ? h('img', { className: 'wl-specImg', src: src, alt: sp ? sp.name : '天赋', draggable: false })
          : h('span', { className: 'wl-specFallback', style: { background: color } }, sp ? sp.name.slice(0, 1) : '?'));
    }
    function RankingCard(props) {
      var s = props.summary, metric = METRICS[props.metric];
      var all = useState(false); var showAll = all[0], setShowAll = all[1];
      var rows = s.rows || [];
      var visible = showAll ? rows : rows.slice(0, 15);
      var total = 0;
      rows.forEach(function (r) { total += num(r[metric.totalKey]); });
      var maxVal = rows.reduce(function (m, r) { return Math.max(m, num(r[metric.rateKey])); }, 0) || 1;
      var metricKey = metric.key === 'heal' ? 'hps' : metric.key === 'taken' ? 'dtps' : 'dps';
      var wcl = props.wcl;
      var haveWcl = !!(wcl && wcl.available);
      // Every fight page uses the same curve-style table as the last boss kill.
      // Class colours/spec icons come from summary.profile (canonical across the
      // whole log, derived from the latest boss kill), never per-fight guessing.
      var profiles = (s && s.profiles) || {};
      var hasCanonical = rows.some(function (r) { return !!(r && r.profile); });
      var curveMode = hasCanonical || !!(haveWcl && wcl.scoreMethod === 'wcl-spec-curve');
      var scoreCol = curveMode ? 'WCL 曲线分' : '排名%';
      var cols = metric.key === 'damage' ? [scoreCol, '玩家', 'DPS', '伤害总量', '占比', '暴击', '死亡', '打断']
        : metric.key === 'heal' ? [scoreCol, '玩家', 'HPS', '治疗总量', '占比', '过量治疗', '暴击', '死亡', '驱散']
          : ['承伤排名%', '玩家', 'DTPS', '承伤总量', '占比', '死亡', '打断'];
      function th(label, i) {
        var tip = i === 0 ? (curveMode
          ? '首列来自 WCL V2 区服专精曲线（WCL Forever 配置区公开榜）：输出/治疗 = 按本地技能推断专精，在该区公开榜上用本地数值定位排名位置，再由最多 9 个公开样本的真实 WCL parse 分数锚点估算的参考分（≈/≥，不是 WCL 官方对本玩家的评分）；锚点之间分段线性插值；低于最低有效锚点时按「0→该锚点」比例估算 ≈ 低段近似分（不是上下限或官方保底分）；高于顶部且顶部有真实锚点才给 ≥ 参考；其余无法定位才不给分；坦克/专精待确认不评输出治疗分；本次口径不抓取、不评估承伤 DTPS'
          : '首列来自 WCL：输出和治疗显示同职业公开样本的真实 WCL 分数（旧缓存回退时显示旧榜排名分位）；承伤显示低于约多少百分比同职业样本的低分位参考；只按整场 Boss 战映射') : null;
        return h('th', { key: label + i, className: i === 1 ? 'is-left' : '', title: tip || undefined }, label);
      }

      return h('div', { className: 'wl-card' },
        h('div', { className: 'wl-cardHead' },
          h('div', { className: 'wl-cardTitle' }, metric.tableLabel),
          h('div', { className: 'wl-cardNote' }, '共 ' + rows.length + ' 名玩家 · 首列 ' + (curveMode ? 'WCL 专精曲线评分' : 'WCL 排名%') + ' · 点击某行查看个人详情')
        ),
        h('div', { className: 'wl-cardBody' },
          h('div', { className: 'wl-tableWrap' },
            h('table', { className: 'wl-table' },
              h('thead', null, h('tr', null, cols.map(th))),
              h('tbody', null, visible.length ? visible.map(function (r, i) {
                var c = colorFor(r.guid || r.name);
                var prof = r.profile || (r.guid ? profiles[r.guid] : null) || null;
                var wr = haveWcl ? wclFindRow(wcl, r) : null;
                var sp = prof ? inferSpec(prof) : (wr ? inferSpec(wr) : null);
                var cname = prof && prof.className ? prof.className : (wr && wr.className ? wr.className : '');
                var cc = cname ? classColorFor(cname) : c;
                var pi = wclParseInfo(r, metricKey, wcl, props.wclBusy, props.wclError, props.rangeActive);
                var val = num(r[metric.rateKey]);
                var part = num(r[metric.totalKey]);
                var share = pctOf(part, total);
                var n = splitName(r.name);
                var specSourceTip = prof && prof.specOverride ? '已按本地人工校正专精' : '本地技能构成推断，与最后一场 Boss 战统一';
                var specConf = (prof && prof.specConfidence) || (wr && wr.specConfidence);
                var specGuess = (prof && prof.specGuessZh) || (wr && wr.specGuessZh) || '';
                var specTipText = sp ? (sp.name + '（' + specSourceTip + '）') : (cname && specConf === 'unknown' ? ('专精待确认' + (specGuess ? '，倾向 ' + specGuess : '') + '（证据不足，不评输出/治疗分）') : '');
                var nameTip = r.name + (cname ? (' · ' + cname + (specTipText ? (' · ' + specTipText) : '')) : '');
                var nameColor = { color: 'color-mix(in srgb, ' + cc + ' 74%, var(--wl-text))' };
                var restColor = { color: 'color-mix(in srgb, ' + cc + ' 52%, var(--wl-sub))' };
                var cells = [
                  h('td', { key: 'parse', className: 'wl-parse' + (pi.tone ? ' t-' + pi.tone : '') + (pi.none ? ' is-none' : ''), title: pi.tip, style: pi.pc ? { '--pc': pi.pc } : null },
                    h('div', { className: 'wl-parseMain' }, pi.main),
                    pi.sub ? h('div', { className: 'wl-parseSub' }, pi.sub) : null
                  ),
                  h('td', { key: 'player', className: 'is-left' }, h('div', { className: 'wl-playerCell' },
                    sp ? h(SpecBadge, { spec: sp, color: cc, title: cname + ' · ' + sp.name + '（' + specSourceTip + '）' })
                      : h('span', { className: 'wl-pDot', style: { background: cc } }),
                    h('span', { className: 'wl-pName', title: nameTip, style: nameColor }, n.main),
                    n.rest ? h('span', { className: 'wl-pRest', title: nameTip, style: restColor }, n.rest) : null
                  )),
                  h('td', { key: 'rate' }, h('div', { className: 'wl-barWrap' },
                    h('div', { className: 'wl-barBg', style: { width: Math.max(2, pctOf(val, maxVal)) + '%', background: cc } }),
                    h('span', { className: 'wl-barNum' }, exact(val))
                  )),
                  h('td', { key: 'total' }, h('span', { className: 'wl-total' }, exact(part))),
                  h('td', { key: 'share', className: 'wl-dim' }, pct(share)),
                ];
                if (metric.key === 'damage') {
                  cells.push(h('td', { key: 'crit', className: 'wl-dim' }, pct(r.critPct)));
                  cells.push(h('td', { key: 'death', className: num(r.deaths) > 0 ? 'wl-danger' : 'wl-dim' }, String(r.deaths || 0)));
                  cells.push(h('td', { key: 'int', className: num(r.interrupts) > 0 ? '' : 'wl-dim' }, String(r.interrupts || 0)));
                } else if (metric.key === 'heal') {
                  cells.push(h('td', { key: 'over', className: 'wl-dim' }, fmt(r.overheal)));
                  cells.push(h('td', { key: 'crit', className: 'wl-dim' }, pct(r.critPct)));
                  cells.push(h('td', { key: 'death', className: num(r.deaths) > 0 ? 'wl-danger' : 'wl-dim' }, String(r.deaths || 0)));
                  cells.push(h('td', { key: 'disp', className: num(r.dispels) > 0 ? '' : 'wl-dim' }, String(r.dispels || 0)));
                } else {
                  cells.push(h('td', { key: 'death', className: num(r.deaths) > 0 ? 'wl-danger' : 'wl-dim' }, String(r.deaths || 0)));
                  cells.push(h('td', { key: 'int', className: num(r.interrupts) > 0 ? '' : 'wl-dim' }, String(r.interrupts || 0)));
                }
                var selectRow = function () { if (r.guid && typeof props.onSelect === 'function') props.onSelect(r.guid); };
                return h('tr', {
                  key: r.guid || i,
                  className: 'wl-row' + (props.selectedGuid === r.guid ? ' is-sel' : ''),
                  tabIndex: r.guid ? 0 : -1,
                  'aria-label': '查看 ' + r.name + ' 的个人详情',
                  onClick: selectRow,
                  onKeyDown: function (e) {
                    if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') { e.preventDefault(); selectRow(); }
                  }
                }, cells);
              }) : h('tr', null, h('td', { colSpan: cols.length }, h('div', { className: 'wl-empty' }, '这一段没有可归属到玩家的' + metric.label + '数据'))))
            )
          ),
          rows.length > 15 ? h('button', { type: 'button', className: 'wl-more', onClick: function () { setShowAll(!showAll); } }, showAll ? '收起，只显示前 15 名' : '展开全部 ' + rows.length + ' 名玩家') : null
        )
      );
    }

    function AbilityCard(props) {
      var list = props.list || [], color = props.color || '#c9a24b';
      var max = list.reduce(function (m, a) { return Math.max(m, num(a.total)); }, 0) || 1;
      var openSt = useState(''); var openKey = openSt[0], setOpenKey = openSt[1];
      useEffect(function () { wantSpellMeta((props.list || []).map(function (a) { return a.id; })); }, [props.list]);
      // 只有承伤技能有逐玩家明细；其他指标的行保持纯展示，不可点击。
      var canDrill = props.metric === 'taken' && !!props.breakdown && typeof props.breakdown === 'object';
      return h('div', { className: 'wl-card' },
        h('div', { className: 'wl-cardHead' },
          h('div', { className: 'wl-cardTitle' }, props.title),
          h('div', { className: 'wl-cardNote' }, canDrill && list.length ? '按总量排序 · 点击技能看每人承伤' : '按总量排序 · 前 ' + Math.min(list.length, 20) + ' 项')
        ),
        h('div', { className: 'wl-cardBody' },
          list.length ? list.slice(0, 20).map(function (a, i) {
            var rowKey = String(a.key !== undefined ? a.key : (a.id !== undefined ? a.id : a.name));
            var open = canDrill && openKey === rowKey;
            var rows = open ? ((props.breakdown && props.breakdown[rowKey]) || []) : [];
            var panelId = 'wl-ab-breakdown-' + rowKey.replace(/[^a-zA-Z0-9_-]/g, '_');
            var rowProps = { key: rowKey + '-' + i, className: 'wl-abRow' + (canDrill ? ' is-clickable' : '') + (open ? ' is-open' : '') };
            var tipStats = [['总量', exact(a.total) + '（' + pct(a.pct) + '）'], ['命中', exact(a.hits) + ' 次'], ['暴击率', pct(a.critPct)], ['平均', exact(a.avg)], ['最高', exact(a.max)]];
            var tipHint = canDrill ? (open ? '点击收起玩家承伤明细' : '点击查看哪些玩家承受了「' + a.name + '」') : '';
            if (canDrill) {
              rowProps.type = 'button';
              rowProps.style = { '--wl-ab': color };
              rowProps['aria-expanded'] = open;
              rowProps['aria-controls'] = panelId;
              rowProps.onClick = function () { setOpenKey(function (prev) { return prev === rowKey ? '' : rowKey; }); };
              rowProps.onFocus = function (ev) { openSpellTip(a.id, a.name, tipStats, tipHint, ev.currentTarget.getBoundingClientRect(), true); };
              rowProps.onBlur = closeSpellTip;
            }
            var row = h(canDrill ? 'button' : 'div', rowProps,
              h('div', { className: 'wl-abRank' }, i + 1),
              h('div', { className: 'wl-abName' },
                canDrill ? h('span', { className: 'wl-abCaret', 'aria-hidden': 'true' }, '▸') : null,
                h(SpellInline, { id: a.id, name: a.name, stats: tipStats, hint: tipHint, noFocus: canDrill })
              ),
              h('div', { className: 'wl-abTrack' }, h('div', { className: 'wl-abFill', style: { width: Math.max(2, pctOf(num(a.total), max)) + '%', background: color } })),
              h('div', { className: 'wl-abVal' }, exact(a.total)),
              h('div', { className: 'wl-abPct' }, pct(a.pct)),
              h('div', { className: 'wl-abHits' }, exact(a.hits) + ' 次')
            );
            if (!open) return row;
            var maxVictim = rows.reduce(function (m, r) { return Math.max(m, num(r.total)); }, 0) || 1;
            var breakdown = h('div', { className: 'wl-abSub', id: panelId, role: 'region', 'aria-label': '承受「' + a.name + '」的玩家明细' },
              h('div', { className: 'wl-abSubHead' },
                h('span', null, '谁承受了「', h('b', null, a.name), '」'),
                h('span', null, rows.length ? rows.length + ' 名玩家 · 共 ' + exact(a.total) + '（团队承伤 ' + pct(a.pct) + '）' : '')
              ),
              rows.length ? h('div', { className: 'wl-abVictims' }, rows.map(function (r, ri) {
                return h('div', { key: r.guid || ri, className: 'wl-abVictim' },
                  h('span', { className: 'wl-abVRank' }, ri + 1),
                  h('span', { className: 'wl-abVName', title: r.name }, r.name),
                  h('div', { className: 'wl-abVTrack' }, h('div', { className: 'wl-abVFill', style: { width: Math.max(2, pctOf(num(r.total), maxVictim)) + '%', background: color } })),
                  h('span', { className: 'wl-abVVal', title: '实际承受伤害' }, exact(r.total)),
                  h('span', { className: 'wl-abVPct', title: '占该技能团队承伤的百分比' }, pct(r.pct)),
                  h('span', { className: 'wl-abVHits', title: '造成伤害的命中次数' }, exact(r.hits) + ' 次')
                );
              })) : h('div', { className: 'wl-abSubEmpty' }, '该技能暂无玩家承伤明细')
            );
            return h(React.Fragment, { key: 'ab-' + rowKey + '-' + i }, row, breakdown);
          }) : h('div', { className: 'wl-empty' }, '暂无技能数据')
        )
      );
    }

    var EV_META = {
      death: { label: '阵亡', color: '#d2554f', short: '亡' },
      feign: { label: '假死', color: '#c9a24b', short: '假' },
      interrupt: { label: '打断', color: '#3f86c9', short: '断' },
      dispel: { label: '驱散', color: '#3f9e7a', short: '驱' },
      encounter_start: { label: '首领战开始', color: '#c9a24b', short: '始' },
      encounter_end: { label: '首领战结束', color: '#8a7bd8', short: '终' }
    };
    function eventSummary(e) {
      if (e.type === 'death') return [h('b', null, e.srcName || '未知'), ' 阵亡'];
      if (e.type === 'feign') return [h('b', null, e.srcName || '未知'), ' 假死', h('span', { className: 'wl-dim' }, '（猎人假死，不计阵亡）')];
      if (e.type === 'interrupt') return [h('b', null, e.srcName || '未知'), ' 用「', e.by || '?', '」打断 ', h('b', null, e.dstName || '未知'), ' 的「', e.spell || '?', '」'];
      if (e.type === 'dispel') return [h('b', null, e.srcName || '未知'), ' 用「', e.by || '?', '」驱散 ', h('b', null, e.dstName || '未知'), ' 的「', e.spell || '?', '」'];
      if (e.type === 'encounter_start') return ['首领战开始：', h('b', null, e.name || '未知首领')];
      if (e.type === 'encounter_end') return ['首领战结束：', h('b', null, e.name || '未知首领'), ' · ', e.success === 1 ? '击杀' : '失败'];
      return [e.type || '事件'];
    }

    function EventsCard(props) {
      var filters = [['all', '全部'], ['death', '阵亡'], ['feign', '假死'], ['interrupt', '打断'], ['dispel', '驱散'], ['encounter_start', '首领开始'], ['encounter_end', '首领结束']];
      var events = props.events || [];
      var win = props.window && props.window.active ? props.window : null;
      return h('div', { className: 'wl-card' },
        h('div', { className: 'wl-cardHead' },
          h('div', { className: 'wl-cardTitle' }, '关键事件时间线', win ? h('span', { className: 'wl-badge is-neutral' }, '选区内 +' + clockT(win.fromSec) + ' → +' + clockT(win.toSec)) : null),
          h('div', { className: 'wl-evFilters' }, filters.map(function (f) {
            return h('button', { key: f[0], type: 'button', className: 'wl-evFilter' + (props.type === f[0] ? ' is-on' : ''), onClick: function () { props.onType(f[0]); } }, f[1]);
          }))
        ),
        h('div', { className: 'wl-cardBody' },
          props.loading ? h('div', { className: 'wl-loading' }, h('div', { className: 'wl-spinner' }), '读取事件中…')
            : events.length ? h('div', { className: 'wl-evList' }, events.map(function (e, i) {
              var m = EV_META[e.type] || { label: e.type, color: '#888', short: '?' };
              return h('div', { key: i, className: 'wl-ev' },
                h('span', { className: 'wl-evTime' }, '+' + clock(e.rel)),
                h('span', { className: 'wl-evIcon', style: { background: m.color }, title: m.label }, m.short),
                h('div', { className: 'wl-evText' }, eventSummary(e)),
                h('span', { className: 'wl-evClock', title: '本地记录时间' }, e.clock || '')
              );
            })) : h('div', { className: 'wl-empty' }, win ? '所选时间窗与该筛选下没有关键事件' : '该筛选下暂无关键事件（日志只包含战斗记录，不包含聊天）'),
          events.length > 0 ? h('div', { className: 'wl-cardNote', style: { marginTop: '6px' } }, '显示 ' + events.length + ' 条' + (props.count > events.length ? ' / 共 ' + props.count + ' 条' : '') + ' · 时间戳为该战斗段内相对时间' + (win ? ' · 仅统计选区' : '')) : null
        )
      );
    }

    /* ------------------------- AI 对话 / 阵亡回放 / 战斗对比 ------------------------- */

    function AIIcon() {
      return h('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, focusable: false },
        h('path', { d: 'M11 3.4l1.6 4.4 4.4 1.6-4.4 1.6L11 15.4l-1.6-4.4L5 9.4l4.4-1.6z' }),
        h('path', { d: 'M18.4 14.6l.8 2.1 2.1.8-2.1.8-.8 2.1-.8-2.1-2.1-.8 2.1-.8z' }),
        h('path', { d: 'M5 15.8v4' })
      );
    }

    function TimelineCard(props) {
      var tl = props.timeline || {};
      var dur = Math.max(num(props.durationSec) || num(tl.durationSec) || 0.001, 0.001);
      var metric = METRICS[props.metric] || METRICS.damage;
      var vals = tl[props.metric] || [];
      var b = Math.max(1, num(tl.bucketSec) || 1);
      var W = 1000, H = 92;
      var max = vals.reduce(function (m, v) { return Math.max(m, num(v)); }, 0) || 1;
      var range = props.range;
      var win = range ? {
        fromSec: num(range.from !== undefined ? range.from : range.fromSec),
        toSec: num(range.to !== undefined ? range.to : range.toSec)
      } : null;
      if (win && !(win.toSec > win.fromSec)) win = null;
      var dragSt = useState(null); var drag = dragSt[0], setDrag = dragSt[1];
      var chartRef = useRef(null);
      var isDragging = !!(drag && drag.moved);
      var shown = isDragging ? drag : win;
      function clamp(v, a, c) { return Math.max(a, Math.min(c, v)); }
      function timeAt(clientX) {
        var el = chartRef.current; if (!el) return 0;
        var r = el.getBoundingClientRect();
        return clamp(((clientX - r.left) / Math.max(r.width, 1)) * dur, 0, dur);
      }
      function begin(e) {
        if (e.button !== undefined && e.button !== 0) return;
        e.preventDefault();
        try { if (e.currentTarget && e.currentTarget.setPointerCapture) e.currentTarget.setPointerCapture(e.pointerId); } catch (_e) {}
        var t = timeAt(e.clientX);
        setDrag({ anchor: t, fromSec: t, toSec: t, startX: e.clientX, moved: false });
      }
      function move(e) {
        if (!drag) return;
        var t = timeAt(e.clientX);
        var moved = drag.moved || Math.abs(e.clientX - drag.startX) >= 4;
        setDrag({ anchor: drag.anchor, startX: drag.startX, fromSec: Math.min(drag.anchor, t), toSec: Math.max(drag.anchor, t), moved: moved });
      }
      function finish(e) {
        if (!drag) return;
        var t = timeAt(e.clientX);
        var a = Math.min(drag.anchor, t), c = Math.max(drag.anchor, t);
        var moved = drag.moved || Math.abs(e.clientX - drag.startX) >= 4;
        try { if (e.currentTarget && e.currentTarget.releasePointerCapture) e.currentTarget.releasePointerCapture(e.pointerId); } catch (_e) {}
        setDrag(null);
        if (!moved) return;
        if (c - a < 0.05) return;
        if (a <= 0.001 && c >= dur - 0.001) { props.onClear(); return; }
        props.onSelect(Math.round(a * 100) / 100, Math.round(c * 100) / 100);
      }
      function cancel() { setDrag(null); }
      function clear() { setDrag(null); props.onClear(); }
      function keyDown(e) { if (e.key === 'Escape' && (win || drag)) { e.preventDefault(); clear(); } }
      var rects = [];
      for (var i = 0; i < vals.length; i++) {
        var v = num(vals[i]); if (!(v > 0)) continue;
        var hgt = Math.max(1, (v / max) * (H - 10));
        var bw = Math.max(0.65, ((b / dur) * W) * 0.94);
        rects.push(h('rect', { key: 'b' + i, x: (i * b / dur) * W, y: H - 4 - hgt, width: bw, height: hgt, fill: metric.color, opacity: 0.84 }));
      }
      var deaths = (tl.deaths || []).map(function (d, i) {
        var x = clamp((num(d.relSec) / dur) * W, 2, W - 2);
        return h('polygon', { key: 'd' + i, points: (x - 4) + ',1 ' + (x + 4) + ',1 ' + x + ',7', fill: '#d2554f' });
      });
      var grid = [0.25, 0.5, 0.75].map(function (f) {
        return h('line', { key: 'g' + f, x1: 0, x2: W, y1: H * f, y2: H * f, stroke: 'currentColor', strokeOpacity: 0.1, strokeWidth: 1, vectorEffect: 'non-scaling-stroke' });
      });
      var p1 = shown ? clamp((num(shown.fromSec) / dur) * 100, 0, 100) : 0;
      var p2 = shown ? clamp((num(shown.toSec) / dur) * 100, 0, 100) : 100;
      var rangeText = shown ? ('+' + clockT(shown.fromSec) + ' → +' + clockT(shown.toSec)) : '';
      var rangeDur = shown ? shortDur(num(shown.toSec) - num(shown.fromSec)) : '';
      var ticks = [0, 0.25, 0.5, 0.75, 1].map(function (f) {
        return h('span', { key: 't' + f }, clockT(dur * f));
      });
      return h('div', { className: 'wl-card wl-tlCard' },
        h('div', { className: 'wl-cardHead' },
          h('div', { className: 'wl-cardTitle' }, props.focus && props.focus.kind === 'enemy' ? '目标承伤时间轴' : props.focus && props.focus.kind === 'friend' ? '个人战斗时间轴' : '战斗时间轴',
            shown ? h('span', { className: 'wl-tlSel' }, (isDragging ? '拉取中 ' : '选区 ') + rangeText + ' · ' + rangeDur) : null
          ),
          h('div', { className: 'wl-tlActions' },
            isDragging ? h('span', { className: 'wl-tlSelNote' }, '松手后拉取该段数据')
              : props.loading ? h('span', { className: 'wl-tlSelNote' }, '正在计算选区数据…')
                : h('span', { className: 'wl-cardNote' }, win ? '已切到选区口径' : '按住拖动拉取 · 双击整场'),
            win && !isDragging ? h('button', { type: 'button', className: 'wl-btn', onClick: clear, title: '清除时间选区，恢复整场数据' }, '清除选区') : null
          )
        ),
        h('div', { className: 'wl-cardBody' },
          h('div', {
            className: 'wl-tlChart', ref: chartRef, tabIndex: 0, role: 'img',
            'aria-label': '战斗时间轴。按住鼠标拖动选取一个时间段，双击或按 Esc 恢复整场。',
            onPointerDown: begin, onPointerMove: move, onPointerUp: finish, onPointerCancel: cancel, onLostPointerCapture: cancel,
            onDoubleClick: function (e) { e.preventDefault(); clear(); }, onKeyDown: keyDown
          },
            h('svg', { className: 'wl-tlSvg', viewBox: '0 0 ' + W + ' ' + H, preserveAspectRatio: 'none', 'aria-hidden': true },
              grid, rects, deaths
            ),
            shown ? h('div', { className: 'wl-tlMask', style: { left: 0, width: p1 + '%' } }) : null,
            shown ? h('div', { className: 'wl-tlMask', style: { left: p2 + '%', right: 0 } }) : null,
            shown ? h('div', { className: 'wl-tlSelBox' + (isDragging ? ' is-drag' : ''), style: { left: p1 + '%', width: Math.max(0, p2 - p1) + '%' } }) : null,
            isDragging ? h('span', { className: 'wl-tlSelTxt', style: { left: clamp((p1 + p2) / 2, 10, 90) + '%', transform: 'translateX(-50%)' } }, rangeText + ' · ' + rangeDur) : null
          ),
          h('div', { className: 'wl-tlTicks' }, ticks),
          h('div', { className: 'wl-tlMeta' },
            h('div', { className: 'wl-tlLegend' },
              h('span', null, h('span', { className: 'wl-tlDot', style: { background: metric.color } }), '全队' + metric.label + ' · 每格 ' + (b > 1 ? b + ' 秒' : '1 秒')),
              (tl.deaths || []).length ? h('span', null, h('span', { className: 'wl-tlDot', style: { background: '#d2554f' } }), '阵亡 ' + tl.deaths.length + ' 次（红三角）') : null
            ),
            h('span', { className: 'wl-tlSelNote' }, win ? '排行 / 个人时间线 / 关键事件均仅统计选区内' : '选择后自动重算 DPS / HPS / DTPS 与技能构成')
          )
        )
      );
    }

    function signedNum(v) { if (v === null || v === undefined) return '—'; var n = num(v); return (n > 0 ? '+' : '') + exact(n); }
    function signedPct(v) { if (v === null || v === undefined) return '—'; var n = num(v); return (n > 0 ? '+' : '') + pct(n); }
    function deltaTone(delta, metric) {
      if (delta === null || delta === undefined || num(delta) === 0) return 'wl-dim';
      if (metric === 'taken') return num(delta) < 0 ? 'wl-ok' : 'wl-danger';
      return num(delta) > 0 ? 'wl-ok' : 'wl-danger';
    }

    function summaryAbilityLines(s, metric, n) {
      var list = ((s && s.abilities && s.abilities[metric]) || []).slice(0, n);
      return list.map(function (a) { return '- ' + a.name + '：' + fmt(a.total) + '（占比 ' + pct(a.pct) + '，命中 ' + a.hits + ' 次）'; });
    }

    function buildAnalysisPrompt(s, detail, metric) {
      var mt = METRICS[metric] || METRICS.damage;
      var L = [];
      L.push('请使用 DSH 的 wowlog_* 工具，对下面这场《魔兽世界》战斗日志做一次贴近 WCL 的复盘分析。');
      L.push('');
      L.push('【战斗定位】');
      L.push('- 日志文件：' + s.file);
      L.push('- 战斗段：#' + s.seg.id + '「' + s.seg.name + '」' + (s.seg.isEncounter ? '（' + (s.seg.success === 1 ? '击杀' : '失败') + '）' : '（完整日志）'));
      L.push('- 开始：' + (s.seg.startClock || '--') + '　时长：' + clock(s.seg.durationSec) + '　团队：' + (s.seg.groupSize || '--') + ' 人　难度 ID：' + (s.seg.difficulty || '--'));
      L.push('- 当前排行指标：' + mt.label + '（' + mt.rateLabel + ' / ' + mt.totalLabel + '）');
      var win = s.window && s.window.active ? s.window : null;
      if (win) L.push('- 分析时间窗：战斗段内 +' + clockT(win.fromSec) + ' → +' + clockT(win.toSec) + '（时长 ' + shortDur(win.durationSec) + '，选区切片；DPS/HPS/DTPS 以选区时长为分母）');
      L.push('');
      L.push('【团队概览】');
      L.push('- 总伤害 ' + fmt(s.totals.damage) + ' · 总治疗 ' + fmt(s.totals.heal) + ' · 总承伤 ' + fmt(s.totals.taken) + ' · 阵亡 ' + s.totals.deaths + ' 次 · 过量治疗 ' + fmt(s.totals.overheal));
      L.push('【' + mt.tableLabel + ' · 前 ' + Math.min(12, (s.rows || []).length) + ' 名】');
      (s.rows || []).slice(0, 12).forEach(function (r, i) {
        L.push((i + 1) + '. ' + r.name + ' — ' + mt.rateLabel + ' ' + fmt(r[mt.rateKey]) + ' · 总量 ' + fmt(r[mt.totalKey]) + ' · 阵亡 ' + r.deaths + ' · 暴击 ' + pct(r.critPct) + ' · 过量 ' + fmt(r.overheal) + ' · 打断 ' + r.interrupts + ' · 驱散 ' + r.dispels);
      });
      L.push('');
      L.push('【' + mt.abilityTitle + ' · 前 8 项】');
      var ab = summaryAbilityLines(s, metric, 8);
      if (ab.length) L = L.concat(ab); else L.push('- 暂无');
      var dlist = s.deaths || [];
      L.push('');
        var flist = s.feigns || [];
        L.push('【阵亡】共 ' + dlist.length + ' 次' + (dlist.length ? '：' + dlist.slice(0, 12).map(function (d) {
          return d.name + ' @ ' + clock(d.rel) + (d.kb ? '（致命：' + (d.kb.srcName || '?') + '「' + d.kb.spell + '」' + fmt(d.kb.amount) + '）' : '');
        }).join('；') : ''));
        if (flist.length) L.push('【猎人假死】' + flist.length + ' 次（已从阵亡排除）：' + flist.slice(0, 12).map(function (d) { var e = d.evidence || {}; return d.name + ' @ ' + clock(d.rel) + '（倒地后 ' + ((e.activeAfterMs || 0) / 1000).toFixed(1) + 's 恢复施法「' + (e.resumedSpell || '?') + '」）'; }).join('；'));
      if (detail && detail.player) {
        var p = detail.player;
        L.push('');
        L.push('【当前选中玩家 · ' + p.name + '】');
        L.push('- DPS ' + fmt(p.dps) + ' · HPS ' + fmt(p.hps) + ' · DTPS ' + fmt(p.dtps) + ' · 阵亡 ' + (p.deaths || 0) + ' 次 · 打断 ' + (p.interrupts || 0) + ' · 驱散 ' + (p.dispels || 0));
        function abLine(label, list) {
          var arr = (list || []).slice(0, 6);
          if (arr.length) L.push('- ' + label + '：' + arr.map(function (a) { return a.name + ' ' + fmt(a.total) + '（' + pct(a.pct) + '）'; }).join('；'));
        }
        abLine('伤害技能', detail.damage);
        abLine('治疗技能', detail.heal);
        abLine('承伤技能', detail.taken);
        var casts = (detail.casts || []).slice(0, 8);
        if (casts.length) L.push('- 施法成功次数：' + casts.map(function (c) { return c.name + ' ×' + c.casts; }).join('；'));
        var buffs = (detail.auras || []).filter(function (a) { return a.type === 'BUFF'; }).slice(0, 6);
        if (buffs.length) L.push('- 增益覆盖：' + buffs.map(function (a) { return a.name + ' ' + pct(a.pct) + '（' + a.uptimeSec + 's / ' + a.apps + ' 次）'; }).join('；'));
      }
      L.push('');
      L.push('【分析要求】');
      L.push('1. 先给结论摘要：这场战斗的结果、团队整体表现、最突出的亮点与最大问题。');
      L.push('2. 结合排行、技能构成、阵亡与战斗时长做交叉分析；区分“日志可证实的事实”和“基于经验的推断”，不要编造日志里没有的数据。');
      L.push('3. 选出 1–3 名值得单独点评的玩家（优先当前选中玩家），说明做得好的地方和可改进点。');
      L.push('4. 给出 3–5 条按优先级排序、可执行的改进建议（面向团队指挥或具体玩家）。');
      L.push('5. 需要更细的时间线、玩家详情、死亡回放或跨战斗对比时，请调用 wowlog_analyze / wowlog_player / wowlog_death / wowlog_events / wowlog_compare；如果日志仍在写入，以工具读取到的最新数据为准。' + (win ? '当前快照是时间窗切片：调用 wowlog_analyze / wowlog_player / wowlog_events 时请传 from=' + (Math.round(win.fromSec * 100) / 100) + '、to=' + (Math.round(win.toSec * 100) / 100) + '，保持同一选区口径。' : ''));
      return L.join('\n');
    }

    function buildDeathPrompt(d, playerOrder) {
      var r = d.recap || {};
      var tp = r.taken || { total: 0, hits: 0, abilities: [] };
      var hp = r.healing || { total: 0, hits: 0, abilities: [] };
      var kb = r.killingBlow;
      var feign = !!(d.death && d.death.kind === 'feign');
      var ev = (d.death && d.death.evidence) || {};
      var before = feign ? '倒地前' : '死亡前';
      var L = [];
      L.push(feign ? '请使用 DSH 的 wowlog_death 工具，对下面这次猎人假死识别做核对，并结合倒地前 ' + r.windowSec + ' 秒快照复盘当时局面（这条已从真实阵亡统计排除）。' : '请使用 DSH 的 wowlog_death 工具，对下面这次阵亡做一次 WCL 风格的深度复盘（已从工作台附上死亡前 ' + r.windowSec + ' 秒快照）。');
      L.push('');
      L.push('【定位参数】file="' + d.file + '"；segment="' + d.seg.id + '"；player="' + d.death.name + '"；death=' + playerOrder + '；kind="' + (feign ? 'feign' : 'death') + '"（该玩家本场第 ' + playerOrder + ' 条' + (feign ? '假死记录' : '真实阵亡') + '）');
      L.push('- 战斗段：#' + d.seg.id + '「' + d.seg.name + '」');
      L.push(feign ? '- 假死：' + d.death.name + ' 于 ' + d.death.clock + ' 出现 UNIT_DIED（战斗内 +' + clock(d.death.rel) + '），识别为猎人假死，不计真实阵亡' : '- 阵亡：' + d.death.name + ' @ ' + d.death.clock + '（战斗内 +' + clock(d.death.rel) + '；已排除识别出的猎人假死）');
      if (feign) {
        L.push('- 识别依据：整份日志职业指纹为猎人（' + (ev.classConfidence === 'high' ? '高' : ev.classConfidence === 'medium' ? '中' : '低') + '置信）；倒地后 ' + ((ev.activeAfterMs || 0) / 1000).toFixed(2) + 's 本人恢复施法「' + (ev.resumedSpell || '?') + '」（同场后续成功施法 ' + (ev.postDeathCasts || 0) + ' 次）；倒地至首次恢复施法前没有 SPELL_RESURRECT 或复活类光环');
        if ((ev.postDeathTakenTotal || 0) > 0) L.push('- 旁证：倒地到首次恢复施法前还记录到 ' + ev.postDeathTakenHits + ' 次承伤、共 ' + fmt(ev.postDeathTakenTotal) + '；假死期间可能继续吃场地/持续伤害，所以“有承伤”不否定假死，恢复施法是主动证据');
      } else {
        L.push('- 致命一击：' + (kb ? ((kb.srcName || '未知来源') + '「' + kb.spell + '」-' + exact(kb.amount) + (kb.crit ? '（暴击）' : '')) : '无直接承伤记录'));
      }
      L.push('- 窗口：' + before + ' ' + r.windowSec + ' 秒，实际覆盖 ' + r.actualSec + ' 秒；承伤 ' + exact(tp.total) + ' / ' + tp.hits + ' 次；有效受疗 ' + exact(hp.total) + ' / ' + hp.hits + ' 次（过量 ' + exact(hp.overheal) + '）；施法 ' + ((r.casts || []).length) + ' 次');
      L.push('- 承伤构成：' + ((tp.abilities || []).slice(0, 8).map(function (a) { return a.spell + ' ' + fmt(a.total) + '（' + a.hits + ' 次，最高 ' + fmt(a.max) + '）'; }).join('；') || '无'));
      L.push('- 受疗构成：' + ((hp.abilities || []).slice(0, 8).map(function (a) { return a.spell + ' ' + fmt(a.total) + '（' + a.hits + ' 次）'; }).join('；') || '无'));
      L.push('- ' + before + '施法：' + ((r.casts || []).map(function (c) { return c.spell; }).join('、') || '无'));
      L.push('');
      L.push('【时间线快照（最近 30 条，时间相对于' + (feign ? '倒地' : '死亡') + '）】');
      var tl = (r.timeline || []).slice(-30);
      if (tl.length) {
        tl.forEach(function (e) {
          var t = (Math.round(num(e.rel) * 10) / 10) + 's';
          if (e.kind === 'damage') L.push('- ' + t + ' 承伤：' + (e.srcName || '未知来源') + '「' + e.spell + '」→ ' + d.death.name + ' ' + exact(e.amount) + (e.crit ? '（暴击）' : ''));
          else if (e.kind === 'heal') L.push('- ' + t + ' 受疗：' + (e.srcName || '未知来源') + '「' + e.spell + '」→ ' + d.death.name + ' +' + exact(e.amount) + (num(e.overheal) > 0 ? '（过量 ' + exact(e.overheal) + '）' : ''));
          else L.push('- ' + t + ' 施法：' + d.death.name + ' 施放「' + e.spell + '」');
        });
      } else L.push('- 日志在窗口内没有可回放的事件（可能缺少承伤/治疗/施法记录）。');
      L.push('');
      L.push('【分析要求】');
      if (feign) {
        L.push('1. 先说明这是已识别的猎人假死、不计入阵亡，并解释识别依据；不要把 UNIT_DIED 当成真实死亡或去找致命一击。');
        L.push('2. 复盘倒地前承伤/治疗/施法，指出猎人为什么在此假死、对团队和自身是否合理；有后续承伤或倒地前承伤都不能单独推翻假死结论。');
        L.push('3. 区分“日志明确记录”“日志未覆盖”和“经验推测”，不要编造未出现的事件。');
        L.push('4. 如需验证，可再用 wowlog_death（kind="feign"）或 wowlog_events（type="all" 或 "feign"）读取原始数据。');
      } else {
        L.push('1. 按时间顺序还原死亡经过：先吃到什么、什么时候开始掉血、治疗与自保技能是否到位、致命一击是什么。');
        L.push('2. 区分“日志明确记录”“日志未覆盖（可能是机制杀、环境伤害或记录缺失）”和“基于经验的推测”，不要编造未出现的事件。');
        L.push('3. 指出 1–2 个最关键的可避免失误，并给出该玩家和团队（治疗/坦克/指挥）各自可执行的改进建议。');
        L.push('4. 如需验证，可再用 wowlog_player、wowlog_events、wowlog_death 读取原始数据；假死记录需指定 kind="feign"。');
      }
      return L.join('\n');
    }

    function buildComparePrompt(c) {
      var M = METRICS[c.metric] || METRICS.damage;
      var L = [];
      L.push('请使用 DSH 的 wowlog_compare 工具，对比下面两场《魔兽世界》战斗并做 WCL 风格的差异分析。');
      L.push('');
      L.push('【定位参数】fileA="' + c.a.file + '"，segmentA=' + c.a.seg.id + '，fileB="' + c.b.file + '"，segmentB=' + c.b.seg.id + '，metric="' + c.metric + '"');
      L.push('【A · ' + c.a.fileName + '】#' + c.a.seg.id + '「' + c.a.seg.name + '」· ' + (c.a.seg.isEncounter ? (c.a.seg.success === 1 ? '击杀' : '失败') : '完整日志') + ' · 时长 ' + clock(c.a.seg.durationSec) + ' · 团队 ' + (c.a.seg.groupSize || '--') + ' 人 · ' + M.totalLabel + ' ' + fmt(c.a.totals[M.totalKey]) + ' · 阵亡 ' + c.a.totals.deaths);
      L.push('【B · ' + c.b.fileName + '】#' + c.b.seg.id + '「' + c.b.seg.name + '」· ' + (c.b.seg.isEncounter ? (c.b.seg.success === 1 ? '击杀' : '失败') : '完整日志') + ' · 时长 ' + clock(c.b.seg.durationSec) + ' · 团队 ' + (c.b.seg.groupSize || '--') + ' 人 · ' + M.totalLabel + ' ' + fmt(c.b.totals[M.totalKey]) + ' · 阵亡 ' + c.b.totals.deaths);
      L.push('指标：' + M.label + '（' + M.rateLabel + ' / ' + M.totalLabel + '）；匹配 ' + c.matched + ' 人，仅 A ' + c.onlyA + ' 人，仅 B ' + c.onlyB + ' 人。');
      L.push('');
      L.push('【'+M.tableLabel+'对比 · 前 ' + Math.min(20, c.rows.length) + ' 名】（A → B）');
      c.rows.slice(0, 20).forEach(function (r, i) {
        var rate = r.inA && r.inB ? fmt(r.valueA) + ' → ' + fmt(r.valueB) + '（' + signedNum(r.delta) + ' / ' + (r.pct === null ? (r.valueA === 0 ? (r.valueB > 0 ? '新增' : '持平') : '—') : signedPct(r.pct)) + '）' : (r.inA ? fmt(r.valueA) + '（仅 A）' : fmt(r.valueB) + '（仅 B）');
        var dA = r.a ? r.a.deaths : '—'; var dB = r.b ? r.b.deaths : '—';
        var tot = r.a || r.b || {};
        L.push((i + 1) + '. ' + r.name + '：' + rate + ' · 阵亡 ' + dA + '→' + dB + ' · 总量 ' + (r.a ? fmt(r.a.total) : '—') + '→' + (r.b ? fmt(r.b.total) : '—') + ' · 暴击 ' + (r.a ? pct(r.a.critPct) : '—') + '→' + (r.b ? pct(r.b.critPct) : '—'));
      });
      L.push('');
      L.push('【分析要求】');
      L.push('1. 先说明两场战斗是否可比（时长、团队人数、难度、击杀/失败、阵亡数差异带来的影响）。');
      L.push('2. 按玩家找出提升最大、下滑最大和新出现/缺席的人；说明是整体水涨船高还是个人变化。');
      L.push('3. 对关键差异尝试用 wowlog_player / wowlog_analyze / wowlog_death 回查技能构成、阵亡与时间线，把“可证实的解释”和“仅相关不能证明因果”的推测分开。');
      L.push('4. 给出下一场最值得优先改进的 2–4 件事，并注明证据；不要编造日志里没有的数据。');
      return L.join('\n');
    }

    /* ------------------------------ 右侧日志助手 ------------------------------ */

    var CHAT_SESSION_KEY = 'dsh-wowlog.chat.session';
    var CHAT_WIDTH_KEY = 'dsh-wowlog.chat.width';
    var CHAT_OPEN_KEY = 'dsh-wowlog.chat.open';
    var CHAT_CTX_HEADING = '\n【工作台当前上下文】';

    function chatPlainUserText(text) {
      text = String(text || '');
      var idx = text.lastIndexOf(CHAT_CTX_HEADING);
      return (idx >= 0 ? text.slice(0, idx) : text).replace(/\s+$/, '');
    }

    function chatContextLabel(summary, metric, range, detail, compareOn) {
      if (!summary || !summary.seg) return '等待左侧日志加载后自动附带上下文';
      var mt = METRICS[metric] || METRICS.damage;
      if (compareOn) return '自动附带：双战斗对比 · ' + mt.label;
      var parts = ['自动附带', summary.seg.name || '全部记录', mt.label];
      if (range) parts.push('+' + clockT(range.from) + '→+' + clockT(range.to));
      else if (detail && detail.player) parts.push(splitName(detail.player.name).main);
      return parts.join(' · ');
    }

    function buildChatContext(summary, detail, metric, range, compareOn, cmpData, cmpFile) {
      if (!summary || !summary.seg) return '';
      var mt = METRICS[metric] || METRICS.damage;
      var seg = summary.seg;
      var L = ['', '【工作台当前上下文】'];
      L.push('- 日志文件：' + summary.file);
      L.push('- 战斗段：#' + seg.id + '「' + seg.name + '」' + (seg.isEncounter ? '（' + (seg.success === 1 ? '击杀' : '失败') + '）' : '（完整日志）'));
      L.push('- 整场时长：' + clock(seg.durationSec) + '　团队：' + (seg.groupSize || '--') + ' 人　难度 ID：' + (seg.difficulty || '--'));
      L.push('- wowlog_* 工具定位参数：file="' + summary.file + '"，segment=' + seg.id + '（纯数字，不要加 #）。');
      L.push('- 左侧当前指标：' + mt.label + '（' + mt.rateLabel + ' / ' + mt.totalLabel + '）');
      if (compareOn && cmpData && cmpData.b && cmpData.b.seg) {
        var bfile = cmpFile || '';
        L.push('- 当前处于双战斗对比：A = 当前文件 #' + seg.id + '；B = ' + bfile + ' #' + cmpData.b.seg.id + '「' + cmpData.b.seg.name + '」；metric="' + metric + '"。需要对比差异时请调用 wowlog_compare（fileA="' + summary.file + '", segmentA=' + seg.id + ', fileB="' + bfile + '", segmentB=' + cmpData.b.seg.id + ', metric="' + metric + '"）。');
      } else if (range) {
        var fromSec = Math.round(num(range.from) * 100) / 100;
        var toSec = Math.round(num(range.to) * 100) / 100;
        L.push('- 分析时间窗：战斗段内 +' + clockT(fromSec) + ' → +' + clockT(toSec) + '（时长 ' + shortDur(toSec - fromSec) + '）。当前左侧所有指标、排行、技能构成、个人时间线与关键事件都只统计这个选区；调用 wowlog_analyze / wowlog_player / wowlog_events 等工具时请传 from=' + fromSec + '、to=' + toSec + '，保持同一口径。');
      } else {
        L.push('- 当前没有时间选区，按整场战斗回答。');
      }
      if (detail && detail.player) {
        var p = detail.player;
        L.push('- 当前选中玩家：' + p.name + '（DPS ' + fmt(p.dps) + '，HPS ' + fmt(p.hps) + '，DTPS ' + fmt(p.dtps) + '，阵亡 ' + (p.deaths || 0) + ' 次）');
      }
      L.push('- 请基于左侧上下文与 wowlog_* 工具的真实数据回答；需要更细的事件、玩家、死亡回放或对比时再查证，区分日志事实与推断，不要编造数据。日志仍在写入时以工具最新读取为准。');
      return L.join('\n');
    }

    function chatErrorFromSnap(snap) {
      if (!snap) return '';
      if (snap.promptError && snap.promptError.error) {
        var e = snap.promptError.error;
        return (snap.promptError.op === 'stop' ? '停止失败：' : '发送失败：') + (e.message || e.code || '未知错误');
      }
      if (snap.lastAgentError) return '回答出错：' + String(snap.lastAgentError);
      return '';
    }

    function chatExtractText(content) {
      if (typeof content === 'string') return content;
      if (!Array.isArray(content)) return '';
      var parts = [];
      content.forEach(function (b) { if (b && b.type === 'text' && typeof b.text === 'string') parts.push(b.text); });
      return parts.join('\n');
    }

    function chatMessagesFromEntries(entries) {
      var out = [];
      (entries || []).forEach(function (entry) {
        if (!entry) return;
        if (entry.type === 'transient') {
          var te = entry.event;
          if (!te || te.type !== 'assistant/live-chunk') return;
          var td = te.data || {}; var chunk = td.chunk || {};
          if (chunk.type !== 'text-delta' || !chunk.text) return;
          var last = out[out.length - 1];
          if (last && last.role === 'assistant' && last.streaming && last.turn === td.turn && last.step === td.step) {
            last.text += chunk.text;
          } else {
            out.push({ key: 'live-' + td.turn + '-' + td.step + '-' + out.length, role: 'assistant', text: chunk.text, streaming: true, turn: td.turn, step: td.step });
          }
          return;
        }
        var ev = entry.event;
        if (!ev) return;
        var data = ev.data || {};
        if (ev.type === 'user/message') {
          if (data.source && data.source.kind === 'user') {
            var ut = chatExtractText(data.content);
            if (ut) out.push({ key: 'u-' + ev.seq, role: 'user', text: chatPlainUserText(ut) });
          }
        } else if (ev.type === 'assistant/message') {
          var at = chatExtractText(data.message && data.message.content);
          if (at) {
            for (var j = out.length - 1; j >= 0; j--) {
              var om = out[j];
              if (om.role === 'assistant' && om.streaming && om.turn === data.turn && om.step === data.step) { out.splice(j, 1); break; }
            }
            out.push({ key: 'a-' + ev.seq, role: 'assistant', text: at, streaming: false, turn: data.turn, step: data.step });
          }
        } else if (ev.type === 'tool/call') {
          out.push({ key: 'tc-' + ev.seq, role: 'tool', id: data.callId, name: data.name || '工具', status: 'running' });
        } else if (ev.type === 'tool/result') {
          var tid = data.callId || (data.message && data.message.toolCallId) || (data.message && data.message.source && data.message.source.callId);
          var failed = !!(data.error || (data.message && data.message.isError));
          var found = null;
          for (var k = out.length - 1; k >= 0; k--) {
            if (out[k].role === 'tool' && out[k].id === tid && out[k].status === 'running') { found = out[k]; break; }
          }
          if (found) found.status = failed ? 'error' : 'done';
          else out.push({ key: 'tr-' + ev.seq, role: 'tool', id: tid, name: '工具', status: failed ? 'error' : 'done' });
        } else if (ev.type === 'assistant/attempt') {
          if (data.error) {
            for (var a = out.length - 1; a >= 0; a--) {
              if (out[a].role === 'assistant' && out[a].streaming && out[a].turn === data.turn && out[a].step === data.step) { out.splice(a, 1); break; }
            }
          }
        }
      });
      return out;
    }

    function chatInline(text, kp) {
      var nodes = [];
      var re = /(\*\*[^*]+\*\*|`[^`]+`)/g;
      var last = 0; var m; var n = 0;
      while ((m = re.exec(text))) {
        if (m.index > last) nodes.push(text.slice(last, m.index));
        var tok = m[0];
        if (tok.slice(0, 2) === '**') nodes.push(h('strong', { key: kp + '-b' + (n++) }, tok.slice(2, -2)));
        else nodes.push(h('code', { key: kp + '-c' + (n++), className: 'wl-mdCode' }, tok.slice(1, -1)));
        last = m.index + tok.length;
      }
      if (last < text.length) nodes.push(text.slice(last));
      return nodes.length ? nodes : [''];
    }

    function chatRichBlocks(text) {
      var lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
      var out = []; var code = null; var codeBuf = []; var bi = 0;
      lines.forEach(function (line) {
        if (/^```/.test(line)) {
          if (code === null) { code = line.slice(3).trim(); codeBuf = []; }
          else { out.push(h('pre', { key: 'pre' + (bi++), className: 'wl-mdPre' }, codeBuf.join('\n'))); code = null; }
          return;
        }
        if (code !== null) { codeBuf.push(line); return; }
        if (/^\s*$/.test(line)) return;
        var key = 'blk' + (bi++);
        var hm = line.match(/^(#{1,6})\s+(.*)$/);
        if (hm) { out.push(h('div', { key: key, className: 'wl-mdH' }, chatInline(hm[2], key))); return; }
        if (/^\s*([-*_])\1\1+\s*$/.test(line)) { out.push(h('hr', { key: key, className: 'wl-mdHr' })); return; }
        var lm = line.match(/^\s*[-*+]\s+(.*)$/);
        if (lm) { out.push(h('div', { key: key, className: 'wl-mdLi' }, h('span', { className: 'wl-mdBullet' }, '•'), h('span', null, chatInline(lm[1], key)))); return; }
        var qm = line.match(/^\s*>\s?(.*)$/);
        if (qm) { out.push(h('div', { key: key, className: 'wl-mdQuote' }, chatInline(qm[1], key))); return; }
        var nm = line.match(/^\s*(\d+)[.)]\s+(.*)$/);
        if (nm) { out.push(h('div', { key: key, className: 'wl-mdLi' }, h('span', { className: 'wl-mdBullet' }, nm[1] + '.'), h('span', null, chatInline(nm[2], key)))); return; }
        out.push(h('div', { key: key, className: 'wl-mdP' }, chatInline(line.replace(/^\s+/, ''), key)));
      });
      if (code !== null) out.push(h('pre', { key: 'preOpen', className: 'wl-mdPre' }, codeBuf.join('\n')));
      return out;
    }

    function ChatRichText(props) {
      return h('div', { className: 'wl-chatRich' }, chatRichBlocks(props.text));
    }

    class ChatBoundary extends React.Component {
      constructor(props) { super(props); this.state = { err: '' }; }
      static getDerivedStateFromError(e) { return { err: String((e && e.stack) || e || '未知错误') }; }
      componentDidCatch(e) {
        try { window.__wowlogChatError = String((e && e.stack) || e); } catch (e2) { /* ignore */ }
      }
      render() {
        if (this.state.err) {
          return h('aside', { className: 'wl-chat', style: { width: '380px' } },
            h('div', { style: { padding: '18px', color: '#b42318', whiteSpace: 'pre-wrap', fontSize: '12px', lineHeight: 1.6 } }, '日志助手渲染出错：\n' + this.state.err)
          );
        }
        return this.props.children;
      }
    }

    function ChatPane(props) {
      var refState = useState(null); var chatRef = refState[0], setChatRef = refState[1];
      var liveState = useState(null); var liveStored = liveState[0], setLive = liveState[1];
      var textState = useState(''); var text = textState[0], setText = textState[1];
      var sendingState = useState(false); var sending = sendingState[0], setSending = sendingState[1];
      var stoppingState = useState(false); var stopping = stoppingState[0], setStopping = stoppingState[1];
      var errState = useState(''); var localErr = errState[0], setErr = errState[1];
      var widthState = useState(function () { var w = parseInt(readStored(CHAT_WIDTH_KEY, '380'), 10); return isFinite(w) && w >= 320 && w <= 600 ? w : 380; });
      var chatWidth = widthState[0], setChatWidth = widthState[1];
      var refBox = useRef({ ref: null });
      var creatingRef = useRef(null);
      var mountedRef = useRef(true);
      var inputRef = useRef(null);
      var bodyRef = useRef(null);
      var stickRef = useRef(true);

      // 挂载时恢复上次的日志助手会话（保留在 localStorage，仅恢复仍然存在的会话）
      useEffect(function () {
        mountedRef.current = true;
        var s = props.sessions;
        var id = readStored(CHAT_SESSION_KEY, '');
        if (id && s && s.list && typeof s.retain === 'function') {
          var listSnap = s.list.getSnapshot();
          if (listSnap && listSnap.byId && listSnap.byId[id]) {
            try {
              var held = s.retain(id, { source: 'controllerOperation' });
              refBox.current.ref = held;
              held.ready.then(function () {
                if (!mountedRef.current || refBox.current.ref !== held) return;
                setChatRef(held);
              }, function () {
                if (refBox.current.ref === held) { refBox.current.ref = null; try { held.release(); } catch (e) { /* ignore */ } }
                if (mountedRef.current) writeStored(CHAT_SESSION_KEY, '');
              });
            } catch (e) { writeStored(CHAT_SESSION_KEY, ''); }
          } else {
            writeStored(CHAT_SESSION_KEY, '');
          }
        }
        return function () {
          mountedRef.current = false;
          var held = refBox.current.ref; refBox.current.ref = null;
          if (held) { try { held.release(); } catch (e) { /* ignore */ } }
        };
      }, [props.sessions]);

      // 订阅当前 DSH 会话的生命周期与事件窗口
      useEffect(function () {
        if (!chatRef) { setLive(null); return; }
        var alive = true;
        var bind = chatRef.binding;
        function sync() {
          if (!alive) return;
          var sn = bind.session.getSnapshot();
          var win = bind.eventSource.getSnapshot();
          setLive({ session: sn, window: win });
        }
        sync();
        var offS = bind.session.subscribe(sync);
        var offE = bind.eventSource.subscribe(sync);
        return function () {
          alive = false;
          try { if (typeof offS === 'function') offS(); } catch (e) { /* ignore */ }
          try { if (typeof offE === 'function') offE(); } catch (e) { /* ignore */ }
        };
      }, [chatRef]);

      var live = chatRef && liveStored && liveStored.session && liveStored.session.sessionId === chatRef.binding.session.sessionId ? liveStored : null;
      var sessionSnap = live && live.session;
      var winSnap = live && live.window;
      var entries = (winSnap && winSnap.entries) || [];
      var messages = useMemo(function () { return chatMessagesFromEntries(entries); }, [entries]);
      var running = !!(sessionSnap && sessionSnap.running);
      var loadingChat = !!chatRef && !live;
      var snapErr = chatErrorFromSnap(sessionSnap);
      var err = localErr || snapErr;
      var lastMsg = messages.length ? messages[messages.length - 1] : null;
      var bottomKey = messages.length + ':' + (lastMsg && typeof lastMsg.text === 'string' ? lastMsg.text.length : 0) + ':' + running;

      useEffect(function () {
        var el = bodyRef.current;
        if (el && stickRef.current) el.scrollTop = el.scrollHeight;
      }, [bottomKey, loadingChat, props.open]);

      useEffect(function () {
        var el = inputRef.current;
        if (!el) return;
        el.style.height = 'auto';
        el.style.height = Math.min(el.scrollHeight || 36, 132) + 'px';
      }, [text, chatWidth]);

      async function ensureChat() {
        if (refBox.current.ref) return refBox.current.ref;
        if (creatingRef.current) return creatingRef.current;
        var s = props.sessions;
        if (!s || typeof s.create !== 'function' || typeof s.retain !== 'function') throw new Error('当前 DSH 版本未提供 sessions 服务，无法在面板内创建对话');
        var creating = (async function () {
          var opts = {};
          try {
            var items = (props.workspaces && props.workspaces.list && props.workspaces.list.getSnapshot().items) || [];
            var ls = s.list.getSnapshot();
            var chosen = null;
            var ids = (ls && ls.ids) || [];
            for (var i = 0; i < ids.length; i++) {
              var row = ls.byId && ls.byId[ids[i]];
              if (row && row.retainedBy && num(row.retainedBy.mainView) > 0) { chosen = row; break; }
            }
            var ws = null;
            if (chosen && chosen.cwd) {
              for (var j = 0; j < items.length; j++) { if (items[j].path === chosen.cwd) { ws = items[j]; break; } }
            }
            if (!ws && items.length) ws = items[0];
            if (ws) opts.workspaceId = ws.workspaceId;
            else if (chosen && chosen.cwd) opts.cwd = chosen.cwd;
          } catch (e) { /* use host default workspace */ }
          var id = await s.create(opts);
          if (!mountedRef.current) throw new Error('对话面板已关闭');
          var held = s.retain(id, { source: 'controllerOperation' });
          refBox.current.ref = held;
          try { await held.ready; }
          catch (e) {
            if (refBox.current.ref === held) refBox.current.ref = null;
            try { held.release(); } catch (e2) { /* ignore */ }
            throw e;
          }
          if (!mountedRef.current || refBox.current.ref !== held) {
            if (refBox.current.ref === held) refBox.current.ref = null;
            try { held.release(); } catch (e3) { /* ignore */ }
            throw new Error('对话面板已关闭');
          }
          writeStored(CHAT_SESSION_KEY, id);
          setChatRef(held);
          try { await held.binding.session.rename('WoW 日志助手'); } catch (e4) { /* title is optional */ }
          return held;
        })();
        creatingRef.current = creating;
        try { return await creating; }
        finally { if (creatingRef.current === creating) creatingRef.current = null; }
      }

      async function send() {
        var raw = String(text || '').trim();
        if (!raw || sending || running) return;
        setErr('');
        setSending(true);
        stickRef.current = true;
        setText('');
        try {
          var held = await ensureChat();
          var combined = raw + buildChatContext(props.summary, props.detail, props.metric, props.range, props.compareOn, props.cmpData, props.cmpFile);
          var result = await held.binding.session.prompt([{ type: 'text', text: combined }], 'queue');
          if (result && result.ok === false) {
            var re = result.error || {};
            throw new Error(re.message || re.code || '消息未被 DSH 接受');
          }
        } catch (e) {
          if (mountedRef.current) {
            setErr(errText(e));
            setText(function (prev) { return prev ? prev : raw; });
          }
        } finally {
          if (mountedRef.current) setSending(false);
        }
      }

      async function stop() {
        if (!chatRef || stopping) return;
        setErr('');
        setStopping(true);
        try {
          var result = await chatRef.binding.session.cancel();
          if (result && result.ok === false) {
            var re = result.error || {};
            throw new Error(re.message || re.code || '停止请求未被 DSH 接受');
          }
        } catch (e) {
          if (mountedRef.current) setErr(errText(e));
        } finally {
          if (mountedRef.current) setStopping(false);
        }
      }

      function newChat() {
        if (sending) return;
        var held = refBox.current.ref; refBox.current.ref = null;
        if (held) { try { held.release(); } catch (e) { /* ignore */ } }
        writeStored(CHAT_SESSION_KEY, '');
        setChatRef(null); setLive(null); setErr(''); setText(''); stickRef.current = true;
      }

      function quickUse(q) {
        setText(q); setErr('');
        setTimeout(function () {
          var el = inputRef.current;
          if (!el) return;
          try { el.focus(); el.setSelectionRange(q.length, q.length); } catch (e) { /* ignore */ }
        }, 0);
      }

      function onKeyDown(e) {
        if (e.key === 'Enter' && !e.shiftKey && !(e.nativeEvent && e.nativeEvent.isComposing)) {
          e.preventDefault();
          if (!running && !sending) send();
        }
      }

      function onBodyScroll() {
        var el = bodyRef.current;
        if (!el) return;
        stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 56;
      }

      function startResize(e) {
        if (e.button !== undefined && e.button !== 0) return;
        e.preventDefault();
        var startX = e.clientX; var startW = chatWidth; var last = startW;
        function move(ev) {
          var maxW = Math.max(320, Math.min(600, ((window.innerWidth || 1442) - 720)));
          last = Math.max(320, Math.min(maxW, Math.round(startW + startX - ev.clientX)));
          setChatWidth(last);
        }
        function up() {
          window.removeEventListener('pointermove', move);
          window.removeEventListener('pointerup', up);
          window.removeEventListener('pointercancel', up);
          writeStored(CHAT_WIDTH_KEY, String(last));
        }
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
        window.addEventListener('pointercancel', up);
      }

      var statusText = stopping ? '正在停止…' : running ? '回答中…' : sending ? '正在连接…' : chatRef ? '在线' : '就绪';
      var dotCls = 'wl-chatDot' + ((running || sending || stopping) ? ' is-busy' : chatRef ? '' : ' is-off');
      var ctxLabel = chatContextLabel(props.summary, props.metric, props.range, props.detail, props.compareOn);
      var quick = props.summary ? [
        '总结一下当前这场战斗',
        props.range ? '选区里发生了什么？' : '哪个时间段最值得关注？',
        props.detail && props.detail.player ? '当前选中玩家哪里可以改进？' : '当前这场战斗谁最值得关注？'
      ] : ['怎么用你分析魔兽战斗日志？'];

      var body;
      if (loadingChat) {
        body = h('div', { className: 'wl-chatLoading' }, h('div', { className: 'wl-spinner' }), '正在打开对话…');
      } else if (!messages.length) {
        body = h('div', { className: 'wl-chatWelcome' },
          h('div', { className: 'wl-chatWelcomeIcon' }, h(LogoIcon)),
          h('div', { className: 'wl-chatWelcomeTitle' }, '直接问这场比赛'),
          h('div', { className: 'wl-chatWelcomeText' }, '我会自动读取左侧当前战斗、指标、时间选区和选中玩家，再调用 wowlog_* 工具查证原始日志，给你能落地的复盘建议。'),
          h('div', { className: 'wl-chatQuick' },
            quick.map(function (q) {
              return h('button', { key: q, type: 'button', className: 'wl-chatQuickBtn', onClick: function () { quickUse(q); } }, q);
            })
          )
        );
      } else {
        body = messages.map(function (m) {
          // 只展示用户的问题和助手最终文本；工具调用过程不在对话区刷屏。
          if (m.role === 'tool') return null;
          if (m.role === 'user') {
            return h('div', { key: m.key, className: 'wl-chatMsg is-user' },
              h('div', { className: 'wl-chatBubble' }, m.text)
            );
          }
          return h('div', { key: m.key, className: 'wl-chatMsg is-assistant' },
            h('div', { className: 'wl-chatBubble' },
              h(ChatRichText, { text: m.text }),
              m.streaming ? h('span', { className: 'wl-chatCursor' }) : null
            ),
            h('div', { className: 'wl-chatRole' }, '日志助手')
          );
        });
      }

      return h('aside', { id: 'dsh-wowlog-chat', className: 'wl-chat' + (props.open ? '' : ' is-closed'), style: { width: chatWidth + 'px' }, 'aria-label': 'WoW 日志助手', 'aria-hidden': props.open ? undefined : 'true' },
        h('div', { className: 'wl-chatResizer', onPointerDown: startResize, role: 'separator', 'aria-orientation': 'vertical', title: '拖动调整对话栏宽度' }),
        h('div', { className: 'wl-chatHead' },
          h('div', { className: 'wl-chatAva' }, h(LogoIcon)),
          h('div', { className: 'wl-chatHeadText' },
            h('div', { className: 'wl-chatName' }, 'WoW 日志助手', h('span', { className: 'wl-chatTag' }, 'DSH')),
            h('div', { className: 'wl-chatSub' }, h('span', { className: dotCls }), statusText)
          ),
          h('button', { type: 'button', className: 'wl-chatNew', onClick: newChat, disabled: sending, title: '开始新的对话（当前对话会保留在侧边栏）' }, '＋ 新对话'),
          h('button', { type: 'button', className: 'wl-chatClose', onClick: props.onClose, title: '收起对话栏（保留会话，可从顶部「AI 对话」重新打开）', 'aria-label': '收起 AI 日志助手' }, '收起')
        ),
        h('div', { ref: bodyRef, className: 'wl-chatBody', onScroll: onBodyScroll }, body),
        err ? h('div', { className: 'wl-chatError' },
          h('span', { className: 'wl-chatErrorText' }, err),
          localErr ? h('button', { type: 'button', onClick: function () { setErr(''); } }, '关闭') : null
        ) : null,
        h('div', { className: 'wl-chatFoot' },
          h('div', { className: 'wl-chatContext', title: ctxLabel }, h('span', { className: 'wl-chatDot' }), h('span', { className: 'wl-chatContextText' }, ctxLabel)),
          h('div', { className: 'wl-chatComposer' },
            h('textarea', {
              ref: inputRef, className: 'wl-chatInput', rows: 1, value: text,
              placeholder: running ? '正在回答，可先输入下一个问题…' : '问这场战斗、时间选区或选中玩家…',
              onChange: function (e) { setText(e.target.value); },
              onKeyDown: onKeyDown,
              'aria-label': '和 WoW 日志助手对话'
            }),
            h('div', { className: 'wl-chatFootRow' },
              h('span', { className: 'wl-chatHint' }, running ? '可点右侧按钮停止当前回答' : 'Enter 发送 · Shift+Enter 换行'),
              running
                ? h('button', { type: 'button', className: 'wl-chatSend is-stop', onClick: stop, disabled: stopping, title: '停止当前回答' }, stopping ? '停止中…' : '■ 停止')
                : h('button', { type: 'button', className: 'wl-chatSend', onClick: send, disabled: !text.trim() || sending || !props.sessions, title: '发送消息' }, sending ? '发送中…' : '发送 ↑')
            )
          )
        )
      );
    }

    var WCL_CLASS_DOTS = {
      '战士': '#C69B6D', '圣骑士': '#F48CBA', '猎人': '#AAD372', '萨满祭司': '#0070DD', '牧师': '#F2ECFF',
      '潜行者': '#FFF468', '法师': '#3FC7EB', '术士': '#8788EE', '德鲁伊': '#FF7C0A', '死亡骑士': '#C41E3A',
      '武僧': '#00FF98', '恶魔猎手': '#A330C9', '唤魔师': '#33937F'
    };
    function classColorFor(className, fallback) { return WCL_CLASS_DOTS[className] || fallback || '#8b93a6'; }
    function wclRound1(v) { return Math.round(Number(v || 0) * 10) / 10; }
    var SPEC_ICON_DATA = {
      'ability_backstab': 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAkACQDASIAAhEBAxEB/8QAGgAAAgMBAQAAAAAAAAAAAAAAAAYDBAcFCP/EACoQAAIBAgUDBAIDAQAAAAAAAAECAwQRAAUGEiETMVEHIkFhMkIVgaGx/8QAGAEBAQEBAQAAAAAAAAAAAAAABQQGAwf/xAAnEQACAgEDAgUFAAAAAAAAAAABAgADERIhMQRxBRNRsfBBYZHB4f/aAAwDAQACEQMRAD8A8kMWkdjIzM7NdmY3JJPcnDzoTR02uNUZo9BlkklDSWkeClbpoNxsqlzcRp7WZmN7BSBckY5MWSp/CyTSIsdYZFemDPYCMsF578nkgfGGz0o9NdaarfPKbI83OVwZeIZK5o5nCyvc7FXZ+TKDI3NgLd+Rjgz6gdJwZYtbIo1LkEg+4xHyT01ngyygjpZMrlDSOZYqDrnpxqdoF2XliwcEmx7HnC5raqWho6TLaNqVqZQ7q0D71ll3kEFgbOi+0g25JJ7NhzzTMNS5fUNpIzxNmcyk1xiYvMkfJMbbQE3ncd53ABSRe5xDmGUZJG9PX0kcf8nT1CE1O8NFEvLFokVmTduH5G4WxI7DBi2tqHmbj6ff57RNqlVSatiZjSyVUBbp5hURb2LtacruJ7k27n7wYX9SZiuYZ3V1cJ6cMkztGo5spYkf9wYaGcQBgcmPFPl4Sh6ShunR0+4rMQA5BIBUeee3zzhk0/q5dO0AotOvIGqIAlZGp2pK99yA+Ru2m3awt+2OfLW1FBV1NJmMiToS0bnd1EPFvay+LmxBt2xDluU0EFQ9WtW0kjg2RyPa3w1x3A8f7gQ3lCxM9Kq8K6frKq60IBzvuAewB5/P7mherR0zoj0yhyyrJz3VueUkplnSoIEYckSTuw/JNwKIosGKs5vfGGSagr20PS5LRzJT0lMXWYGUCSVpGLHavcIBYX+z5OL2pauep1C9RWpJmKqgS9U1kbau1R7SLIBbaL8AD7xXybTlLUU/VqWcxxr1Ooj+2Qft8XAFv75xepTQCRMXdSyXOinPI9OPn94yp2twD2wYsV86SVTmkXo04No0Hfb5JPc4MVhjjiGHAOJpWQB6vKpqyomkklAvdjfubH/MW6NFaVm5DLF7SDyLeMGDA7gamE2COwpRsnPc+shSbr0c9ZPDDJPG6LvKC7BiAd3ng4RNVmTLa6XKqSaRKPqdXp3/AGP34HjBgxZRziBdYSKge05tFSJURu7u4IbbwR4GDBgxXByTP//Z',
      'ability_demonhunter_specdps': 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAkACQDASIAAhEBAxEB/8QAGgAAAwADAQAAAAAAAAAAAAAAAAUGAgMEB//EAC0QAAEDAwMCBQQCAwAAAAAAAAECAwQABREGEiETMRQiQVFhBxUycUKBJbHh/8QAGgEAAgIDAAAAAAAAAAAAAAAABAUCAwABBv/EACcRAAEEAgEDAgcAAAAAAAAAAAEAAgMhBBExBRJREyIUQXGBkbHR/9oADAMBAAIRAxEAPwDwuE0m5zn7ghSojzzq1oSOMJKuEn+sU7uOm48iOXLlb/EOrbPSLTgQCsZCSo4JKRnkd+3PBpBdn24Gk+uhShNdcDDZPlCSfXHwKcQzKipi2lu4zpUB7G6RKQT0XQRuKCOSCCcJOecD1q2JodrZpNsjFxDGGSM0WgWDf0K33vQlotVugzHYj5NyhtvoSw952l/iruMbSpKifXt3xXLcbDIfYQiSluDECcohsnIAx/I4yo+/zmqTXs2Wv7a/FnBx63jwi2W0pV0nAVbU8cFRyMkZGUqHOBmCui/A6gtL71wuEh6cehcBIXglXGCB/EAnt8fuskY1tgpd0iPDewTyN73A6s0LIH31r9rGNd/shehgTNpcKx0VEJxgD378UVhdoEoT3A2twpB9/wDlFU+0/NFZHSRJK542NnytOp4c52EWXHGHJTTvUDLTyFlOBgjCSefX+q67RrKF94tsq4vPNhhYWoBsqShY/EnnkBWD+hU7FabStJ/EjBBHBFOdavQlaPjbY0VVwkSwFv7AHUoQg5ST3IUVJOfjFEPjLNNKW5GTIR6LxT6JFefO01f1FYrdEmMJuaJXiFoLIipKygpUDvUo4yo89vfHakt1mO6r1HBTEadWxEwpW1JznIJ7e+ABUrY+ixeYT0tpD0dEhsutrGQpG4ZBH6qx1e+hm5Ki2vEOAhKVNtseRIOME5HKieeTzWmxEHt1ahA52IfQZs913xWvCZuxb6HFf4ua5k5yqOvP+qKiVrmEgtuy9uPRxZoqfwbvKNOTPvlv5P8AVefUTT8C0zVqidUDzDaSMcEewqAny35aktvrBQ2SUgJAAOMZ4+AKKKYsAItB4HviaXWuZKQk7hwRyD80zhzn5krZIDawolSvIBuPzj90UVPQpFvA5XtX0t0HZr5pJqdLfnNuFxSdrLoSnGAe20+5oooqs8rjcuaQTvs8lf/Z',
      'ability_demonhunter_spectank': 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAkACQDASIAAhEBAxEB/8QAGwAAAwACAwAAAAAAAAAAAAAAAAYHBAUBAwj/xAAsEAABAwMDAwMDBQEAAAAAAAABAgMEAAURBhIhMUFREyJhFSNxBxQyQlKR/8QAGAEAAwEBAAAAAAAAAAAAAAAAAAMEBQL/xAAsEQABAwIDBgUFAAAAAAAAAAABAgMRABIEIfAxQVFxoeEFExQi0WGBkbHx/9oADAMBAAIRAxEAPwCQfpDAkzNM3CBcWN8aS24/HdWT7iMFQHdWc5/781zcrSxZ7GbRcoQnzWnYjKH0O7kLbJ3hAI7k5AP+Xa7V3CRpJttFkW2uK7MTLhMrJUhAW0UugHptVwQRyMDIyKZ7FFtur9EPGCFtuKlOhbSgAW3FbCEn8dvjPikBta0XnIpkxx2foTPKoyFKTfw181Eo0J+7TXJhi+jFellsqbPtQcglKc9cJIPPYVXtEabVaLPKuUlYcRH9dbIJICWkoCtp84Xn8EmsTQukVW+7XYSEyYyINxdZjtLQdi1LQpsqGeThGCD896NfatDUy76dtbCvSVIAmOuHcfT9uW0jOB3z5z5NMQ6rEi8H2pI++U9JTXaHC+ZB9qeuWudJuqJb1qvLsaW06uUoBx4pnKaRuI4CQOoCdoz5Bopua0vYLtIl3fVYL9wmyFvAmb6Oxs8ISAoZ4A68eO1FTobWEiW1E6+tCFFKQCD0+a09t1PA+lsxZKR9LZdATJURuVg/cPPIBKiQkDOBz1FN36Uy7A6qa1b7hCkKk7i6024UOKST7FlCse4KBBI5Ac/FR+ZYGPe81c0C3LO9uOleXwo9UFHbGMb+h4xnpWFfbDGg6ejXVp2R9+QWm23UDCgE5KgoeCQCCB1qlbKm4ElJnh+QdRQ4yYAuIz1rZXpy7XGG+v6jNmtxkwm+X3ZCdiBxlagkkqVgDHUnA48ymDN0+3PeciXa2TJq3dvpNsrUHAr+4K8BWOO+c/NSOyRmZt4hw5DpZZfkIbW4lIJQFKAJ+cZprumkm4b5bgznY0hJwEy3EoCu/wDIcJOPPHbOaQ1h7DYDuMCMhxpTeG8o23EzTPIn2fUDpnOWlX7hP2X0KWpaW1p42oPdOMHnnk580VprLLh2GH+yRGauThUXHn1KUkFZAyEj/IAHJ5PJoq8eFYxQlMxz71R6VzcOtUDXuk7Lb9ZMW2My4lh94NqJXlSRt3cHtzUf15OeVcFWlKUohxHVrZbBUdpUADyST/UUUVBg33Xmmy4onLfQySpKSrP+0uRXFNPpcR/JCgofkGqK5cXtQxpd3mobbkexzDIITk8EYJOBxnA6dqKK0GMnUkbe4psC4Hf3qvaA0NYbtp5EueiQ476ikZDu3gY8fmiiisLF4/EpfWA4Yk76gW6u451//9k=',
      'ability_druid_catform': 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAkACQDASIAAhEBAxEB/8QAGgAAAgMBAQAAAAAAAAAAAAAAAAcEBQYDCP/EACwQAAEDAwMCBQMFAAAAAAAAAAECAwQABREGBxIhMRNBUWFxFCJCQ4GCkfH/xAAaAQACAwEBAAAAAAAAAAAAAAADBgAFBwIE/8QALBEAAQMDAgMHBQEAAAAAAAAAAQIDEQAEBRIhE2HBFCIxUVKBsQZxgpHR8P/aAAwDAQACEQMRAD8A897V6H1Jq2eXonGPH58nZT6Mnqe+SDnJ/s03bnI2v0rG8O5RFXCazlBlfSqbSVjyxkA1XaDvc202K0urZbfuN1uiYNvY44bjJwCtzj+RSFYBPvVRuDab3rafdb7cXlW3TluKkt8hjqk4ShKfMnp2GOuTTiyz2VjS0NSuf+2EVll8+9ksiU3a+GwNhpMEmQmNu8qSYHgNjExWQ3A3QuV4Zct1qdRCt2cBqM1wSoeZJ7k/OaWa1FSyoknPfJzU+XGUuSERojiUkApT1Uoj1NRFMLDvhFB55xxHrSxdvuvr1LM/HtWi4+xtrJoNsJCR7T9zXWLcZkVstxpkllBOSlt1SQT64BorT6f251Le7amfDtz62VEgFLZNFRNlcKEhBoa8xj21FC30gjxGoU3tvJkWbpa2XFtbarrZ3CYaFJ6LXI4ISr+KgSR51apug3B1nqbSDspDSI0hhbKUHBdaaUoPcc+ZKgr/ACkpt5fFW16BIWshqHNSXgD+mrsT7BVN69rg7f25++QCy9Iv09T4kJI5pjKIUEBXcEEkH3TTO1ccdCVgwBE/r+/FZ/lcb2a7UEiXFzwz6TqCj7ASfy2qBB01ZbbpK9oejeLqB20ruB7kRm1OhCflWMn2HzS32nsL9x1WyEWtUtfihKUughCR5qWR2AHU06JX1LesnNwnOJsbenwy6noUSHCeBjqHYDP3fvSz1Hu7ITFkQLDbYNtadT4bio7QSSn05dyKDccJCkuPGNJMDzo+KuMhctvNMJ1lwJ1KKoCCQQU+ewAMCOe5mrrcrcudb9WSYFinqjwI4DbaWDwQcdCQB06mikhJkOyX1vPL5rUckk0VWrzb2o6fCmq1+mLBplDamkqIAEkCTzqxsoCbo/D7tPIcbWD3wASD85ArRSbrNuW2zbMx3xExHVJaJHUDpRRXFmo8NQ5L6V679tJcSojcKT1HxtWi0ne7lL2pukCTIU4wh1OEn2zilITk9aKKmQUVMsk+nrQ8U2ht+5CBHf6CrG1wGZUdTjilghfH7SPQe3vRRRVTV1X/2Q==',
      'ability_hunter_beasttaming': 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAkACQDASIAAhEBAxEB/8QAGgAAAwADAQAAAAAAAAAAAAAAAAYHBAUIAf/EAC0QAAEDAgUCBQMFAAAAAAAAAAECAwQFEQAGEiExE0EHIlFhcRUygRQWI0Ji/8QAGQEAAgMBAAAAAAAAAAAAAAAAAgQAAQUD/8QAJhEAAgEBCAEFAQAAAAAAAAAAAQIAAwQREyExQVHwgQUUInGx0f/aAAwDAQACEQMRAD8A5bVQ5ohyJ6gp5D2jpO7qLmpVyr52N/e+MGfogxfpzdusohUlY7Hs38Dk+/xixVfMtIpeS3HIUNC2Ji21IacsotgJI8oFtN9iDze5wveDvh9Cz5mRv6pFqVIob6XUMS0AqD0gDythxQ07Xuq29hbk44PXVFLvkB3zCIAkrsONr42dDoFUrTymqdE6hQnUpS1pQkC4H3KsOSBbHS1Dy7DreTp3hxTmcvxqNTHlKlV2QkBUkaiQ42vTckFJuQe1rgYQfGyNUciqp8KhzXJFElRkCFLQ3oaITcqRoJIB1Eq9wQe+FqPqCVnwwLm2+u7ayADcxRgZIzKwxpj1UR0lR1JZfWU6hsbFHlPFrj0wYTetUJBLgVJd7XTqIHttgw58+Zd68TIlVF+VA0vOayXr22Fhp2x0BCrtKieAtHy7T6g7VIslpKlly3Vpz5cu+hKUi+kqNki9+TuDtBaZl6ozaW5Veg4imsupQ9I6ZITc72A+4gXNr9sMcmusZPejwMvPx5jsd0uuS0bofBGx/IPsRxyML2ujjhQDmDf3iUFGplUy7T6xPZR+4VSoOW3mgptMdCdc3TZIaQqwIA4JPlFlW5xqPG2tNVSl0yiQ6EpmPTzrUwl4rUtIBCdR5PJ9+cYlBzVUaxJU1LpiitplKExypRQm52JtdSh/kc33x7UYz1Dg1CsiI7NlqKWz/F5YiVKB1u2ulClWKUt3JAJJtjJVGFoDMMxoO/sdo2PEGK+SiTJOaZkcdKHFjMMp4QEcfNufk74MUVNRpuYB+vl/SKU9fQplmnoss8lZOgkkk7kkm/4GDGxj0t4HtapzGnj+xGpFenwqG/TGVJ6DTyym9737XsbG3x3OFVPmkIv/AGUL7epwYMMKNYqTkIzxpsyLnHosyXUIfcS26lKyAtJ9QPS9x6Yd6m5KYgSqJHny2qatbbrkZLp0OLLafModyLm1+O2DBhO0ABgRxNKyMWQqdL4qVImNKLLJ0oAFhzgwYMAIZE//2Q==',
      'ability_hunter_focusedaim': 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAkACQDASIAAhEBAxEB/8QAGgAAAgMBAQAAAAAAAAAAAAAAAAYEBQcIAf/EAC8QAAEDAwIEBAYCAwAAAAAAAAECAwQFBhEAIQcSMUETFCJRFSMyYYGRQnEWJDP/xAAaAQABBQEAAAAAAAAAAAAAAAAFAQIDBAYH/8QAKhEAAQMDAwIEBwAAAAAAAAAAAQIDEQAEIQUSMWFxBkGx8BMiI4GRwcL/2gAMAwEAAhEDEQA/ALSLNg3Zb9SRHpU+URs6000lwsqPTAB5lAn+QTjPXGqldqiyrOE95USdT5K0uyJaAtL0YgFJGD1SnBB2znOR21fUT4DQ6p8Qpq2ojrfMgOutr8J5CxkpWEZSlQJIycdAeup19tQ7soTlQoq3HpKfmzILMhLjcopGA40Qf+gwMpVgqAzuRvk7bS2Gmi5aElJyUkyY6HGR2zR5OoOrWll47ROTHvFZncNwV+YIVvtolzYi2wiPHij1PnIICyPqTgjGNiCNWlN4OX3IjLkPLp1LDiQpqKSVq67JykcoOVHue+mqk227Ytm0K7U1VqZIbbU5J5ccrSXPqbST/EAlO/RX2Op1p8ZIVYuClUgx5MOC+/4bUp9aUowQdyOqBv8AjVlsSPqc0bb1K6bbLenpG1MkqCcnqazCq2pftvyvhrdEmzEoSCHqaorZV2+2Dt0I0a2G6OIj6astujKaENA5UKcZIK8E+oDIwPYe2/fRqIrtwefWrKPE+qbR8qD3SKSbO+BU2x3qLO8rUZK3Vu+Y5gDk/T35k4wNJdo25Uavc3lahVlUiOhlx7zHiBwc4+hI5TzA5+46aeaPSq87wIgS2KvFWyKeotxVU1o8gAVt4p9XN130ocF6Aq5bvn0uVV3I48gl1JLAcUv1JGACfSRnqN9SBkpIyD9o9KFJT8Rq4dKZIInzIk+XEfg17fyJ1HqMW3ptVXXKef8AbcDLviIUTsCo+4OSUn7HVJRorrt0UWn05QBXKbajApB5OZQ3wdjgZO+2mTixYdRpdfjtNsVKqxHEDwCwweYOAnbCc9h77/g6deBFjVKi3D/lN0w1QfBaU3Aiun5ja14CnFjHpwk7Dr6iex0qgtSxOffWjFne21nozgURuXxBG7PIMCQMSZOeODTcbAtWNhpyM/McG6335iytw9yeUgD+gNGs84qcVJ0O9JcOhRkSmGPluubYLgJ5h+BgfjRqcFIETWbRpV64kLCDB7028D0+c4PxYr6lKabU80BnHp8RQx+tYvbMp6iXdRJcBZQ4aiuGvm3C2ufHKffbH6GjRpi+Ud/1R3T0gi/B4j+q6ygvqdLE9SUeO5IWFEDGyG8JH9AE/s6z7j7clVpFueJTnkx3pUhuKp1KfUhKjglPsrBOCc40aNPPNZuyAVcNg8SK5tkPux3VR2VqShslI3yTv1J7k9zo0aNUjXWg+4kQFGK//9k=',
      'ability_hunter_swiftstrike': 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAkACQDASIAAhEBAxEB/8QAGQAAAwEBAQAAAAAAAAAAAAAAAAYHCAME/8QALxAAAQMDAgUDAgYDAAAAAAAAAQIDBAAFESExBhITQVEHImEycRQVJEKBkTOhsf/EABgBAAMBAQAAAAAAAAAAAAAAAAIEBgUD/8QAKxEAAQMCAwcDBQAAAAAAAAAAAQIDEQAhBDFBBRITUWGBoSKR8HGxwdHS/9oADAMBAAIRAxEAPwDH7Lbst9asqWo5UpSjkk7kmmvhK0OPLbhMsOP3O4KSwwyj6sKOAkeCrbPYV5OHGI0W2SJ0kZW57GUganB3/v8A5VG9GYc6HxCniRaEplpQr8MVjVkKBSXcdlYyE/32pB5anCUJ08/Nap8K03sxlGLcgrUDAzgGwJ6xMdDPKuV59OeJeHJCnrqIUglCm+hBdK1tpAwcHlAIGo9pNJlxfipUtqOwQ84tPMCnHKE/SjHYDfHmtQy+IPza2xbJLhofZbUluIgHlUhR0BCt0/J8b1EvUiBaZd4lw7FFfuEiA6S7cC6AZHKRzciAMKTvjvse9A4yhtQk3jtR4Tb+IW3wVpEE5xcTn49qUkuy4CEsofUkkc6/1qmsqPcAb+M/FFcJd5gOPHqQ31FPt+vlwB2wKK4J40XQfneqF5WF3zw3kRpOff0H7mtS+kvDvBTfAq7HEdiXQyxl6c3+10JITy51SlOdiNckmkS/xrTb5dwgWiM40lA0dW6pQ5wkfuJ3zprpU29EuNnLBJnx3nHC09HKcZzyq2Sofbb+R4qt8McRWFxPTYnsBwJ/wu+1RBwMkK3p9TQUQAd0ioLEocUeOZKTedOUGLCOVshGlLsC7vsxJz/WcbeZjK6WQQpK1+0EfYE0nW+WllhiM5JbAacJaW4MDJ3wRqM7d+1VLiewwp9olvQGzFldNZbQ0fYo4zjl8/bFZrny5sG5PdFbjIKskYyDjyD8ihWypSup/FFhi0EFS5AEC0azcz9Isf1VVk2OzXN5UyTGjl1f1KWFkqx35kDCvvpRU7jcXPtsJT1JbRA1Sy4AnPkAjSiuPCdFNBCDcOI8/wA0uOoDTy0pJ9qiNfg11YmymeVLbywkHbOlFFaKgN2axWnVoJKSRnTRw7xXfoqwWLi8gDdJUVJP8HP+qL9IFyZfmy4zCn15UVJSU6+dDRRSC1GQJ1FWezsO0vAl5SQVbqrx09vHXO9LlugMyWVLWpaSFcvtx4Hx80UUVoVHkV//2Q==',
      'ability_rogue_eviscerate': 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAkACQDASIAAhEBAxEB/8QAGQAAAwEBAQAAAAAAAAAAAAAAAAUGBwQB/8QAMRAAAQMDAgQEBAYDAAAAAAAAAQIDBAAFEQYhBxITMRQiQVEIMmFxFSMkQoGRUtHw/8QAGQEAAgMBAAAAAAAAAAAAAAAABAUAAwYH/8QAKREAAgEDAwIEBwAAAAAAAAAAAQIDABEhBBIxBVEGE0FhFDJCUnGR4f/aAAwDAQACEQMRAD8A5Jeg7czxJvk6xzpMG3Q5zZZZQwHEulbaVqCXCcgBWRjcjHeuX4rW4VtktQ4sBqMpdui85CE8/nkc605H1SCfc010HxAXqfXFsfu0aJCZdW8mPFiE9NKwrqKS7zblZUkKG3bNQHxdvuL11ZErWFufg4ecV+4qU6pQz74B2+9Z+AMZ1VqfSbViJWszeW4+yzbY6+Va05eX/gjO/wDdMIUR+VLiWSz9PxTuyCs4Qwj1dcPoB3/4Uadt0+7zk2yzW9643CSQWmWkFRIA3UrA2Qkbk/7rbNJ8MndOW/mujogjHirrcJX5SlJG5UkEeVIA8vN27nc4ouPTF3z8oP7NPNR1sabSL5TXlZQt/sUYsPc2uecm54UV5pfh6iLaG49lsj9wZQoh6W5GLi33v3rO+BvsEjsABucmikusOO+q3bsGOH0W1W7TkRoR4gmRAtx8JJy75t0hWdh32ydyaKLM8amxcUhj6R1CRA6wsQc8f0VScdrM7ZX7Tc3NQKuuoBLQevJjtNu8iSFN8wQAFJSsHBIzhRBOKh/iatzkdrSM+UsPTZjM5ciSU46p64I+wGTgeg2rnjKul81na5moJrqz1Ou+VrBDTLQClcx7ZOw/nHrVHreXadcqX4lhco9Nu0abZQ+UdN0rCnZBx3ByfmyNqW6dGDrm9r1NQRsI44qM0hxXuuirGtrRGn7HbpCkBMqY+hcmS/jvlSiBy+oSAAPY0hv2rtX6oaXN1pqOZLjKcDoiKIQ0pY7KLaAE59hitC4gcHrTZ77Z7DoXULt+vU9tzxUBa2yGOmgq5+on5eYhQCVVkb1um3GaFzA4zHSByoKSkkfY/wA70ZO5UWJsPU+v4FE9FgWSYssZklxtX6fdmPZe2QaXyb1NceUqNlDfYAIz/f1oqnYYZjNJZbQEpSOwooD4qEYEdbU+HOoOd0muYMeQL2B7DIxXRJmPvOMLWs/qUIDgBIHLy55R9M+lW3BrC9eLfWlKlQIQXHBGyVLOCce+O1FFHRgA1zeQkjNadAiQbdLeuVvgRYsyOytSHmkYV5jzEZ9sgbem+O5pTwpsFlv/AA8615trEx+RJWjrLyHGgFHZCgQU9zRRRG0NgiqhI8R3xkggXBGDWLcVLDFsWurjbIT8ox2VDphxwEpBAOM4+tFFFVmNAbAVo4ppHQMzEkjua//Z',
      'ability_stealth': 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAkACQDASIAAhEBAxEB/8QAGgAAAgMBAQAAAAAAAAAAAAAAAAYEBQcCA//EAC4QAAEDAwIEBQQCAwAAAAAAAAECAwQABREGIRITMUEHFCJRYSMyUnFCkYGhwf/EABgBAQEBAQEAAAAAAAAAAAAAAAQFAgYD/8QAJxEAAQQBAgUEAwAAAAAAAAAAAQACAwQREzEFEiEzQRQiMtFhofD/2gAMAwEAAhEDEQA/AMVtejRPbVIdEQkALSjlqUpwk+olRznHUk423qtu8G3NTPLQVcSWAS8+XMtkjqQQftHc9z0+Yjt5uEiztyb1c3SwrGGkJSkOKx9oCQOLbrk4AO9d6UtcvVt0Ftbw3HSkOvNNrwVoB6n8jv26e3et3LzQw8owPJRYYZbDuVp+lURtWu2zUjMy27x2fplKk45yDjiyPnGw7bU6yNUss+JUu4oeUbPMDCHSgkJLZbbKVEfCgM/oe1aO7pbRyfDa5w5zUC2NhjaUlKfpkK9Kgo9VcSSCM5zkVgcpdoiXl2HBmmVDOzL60lJ/Ss9we/Q7UKlxESjDARhMt8O9OAQfGP77Vz40z58TXDgjzZCG3YzLgUy8oIcyn7hw4B6dfiilS6NzzISjzDq0ISEoBJISMnYew67D3oqprsPVFi5WsAyvKQ6q4XePDKxyW+FhAz6QO5/ZOSa0rUMO6uWtifEmNiTb8L8w2kIk4AwnC09Uj53zvvSHYdNXGVDk3dKeTHjICwpQPE4oqASlI9zmn/TNlnmE/GkSzGVKyVNpHMdUnp6hnCf2amWa1pxbo7eVRqzwRMIkKYYmmpt1Y0ul66SJybnEXczHkHmNrUlYSeJKge615zgHO5Gc0leOunJ9mctLs+4R5ISx5ZllprlBhCVFQSEZJxlSiSSSSScmnDV2p06fTYrTb3kuy4UYtx3FYzEZLiVgA9yopOT3SSOhrOb1E1PrViRfGUuXNplxSSlDgU8SB93LHqxj2Gw/zR69a0yxp59o6n9pE1mCSDU2zsokX68OO6oniU0nJ99qKmRrRcVw2PJxHn2UthIW2kEEjY99jnO1FKMcmdlzjj1KaNNSnnIJYWQW2UpWkY/ke5/5Vq06uO9wtnAUgrV8kY6/3RRXSt+K2fKyXX0uRK1XcFPuFRQ6UJ+EpAAFM3hW69GbnFl1aOOAX9j0WhfpI/3/AGaKKnQ99yS/tY/AV1dXS7OceI5bizxOKbJRzFfkQDjPTfviiiimFeTQML//2Q==',
      'ability_warrior_defensivestance': 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAkACQDASIAAhEBAxEB/8QAGQAAAgMBAAAAAAAAAAAAAAAAAAcEBQYI/8QALxAAAgIBAgQFAwIHAAAAAAAAAQIDBBEABQYSITEHEyJBURQyYSOBCCRSU6Gx8P/EABoBAAICAwAAAAAAAAAAAAAAAAQFAwYAAgf/xAArEQABAgQCCQUBAAAAAAAAAAABAgMABBEhEjEFExVBYYGRobEiIzJRcfD/2gAMAwEAAhEDEQA/AFJ4BUYuKd/h2jlMm4WXLBWb7z85Pye+e2c66i4M4VlihTdasi8OUZUeBYqMiy27BVyHYysoEQLKRlBnlx2yTrm3+FrZLtTxU28XeeCKVGjSzC/KV5uhKt7NjPU9tdC0uIWp8G1R5hxWglfr1wFeQ5Pz20fpZxwhpkEgYQaczAUi2zjW4LmufLKMfxzw9wpa2ubcKKS0LNuaQRyx2HdWiV8IroxIf7AxPQ59+2lxFwku+2rhu1IZfoKvn2ZUlKLJGMguxPv+CCegAPXVza3N5KVdeY4iiUAY7nHX/JOoCWGh4X4nuSTzJzCGrCFbAkkw3MCe5A83t2yOulofckhrGlUPn9G8cIZatL5wKFv7I7oqE2Wi8EM+2SSVqs0YdIsleX2xhT+NGs5xFU3ivZrwVeUIlZAQ0xGG6kjRroDTDKm0qdSMRArY50FYqCm3Co6t301NL7qmkWngDum8ycVwV99hnfawMyCSDlQjIBGQPj20y+It7WPg27EoZAiTV1UoVYDzGUAg9V9JHQ6RnBPiDcr77RqtBClOSVUkPUuASB0OdNfxnFqsJLlh4Wi3qSO9BJCDyYJ/UTJ7sCnX5OTqozxS4GlpUTQFJ/Qajt4h9JhSFOJUkCtCKdD38xljuEqqoiVpJSQkcajLO5OFUfknA1L3ZYUfa9pWc2fo4ms3ZA+RnmZ2A9vu5j+41W7TyU4U3fcFYOjfoQY7KV+8n2YnAx7DJ76mzGChtF+S80b3ra/zUf8AaQ9Vjx7ZGM/HQe2hJGWM/NAD4Iuo8Bfvl1MFTj4k5cqPyVYc7ds+ghc77xzZtbrPK1OM+rAIYjp7aNZ/cqUBuyGCVkQnIUjOP30aPenpkuKIO8/UCNystgFouOE6FZZ/qSnPJFOeQt1xyk4/1p67fcN/w04hezXrNNUvUJ60pjy8L+Yy+knOBgnp2yT86NGtphI2O6aXFPMQIUdopv8AcZ/hyFLe42rFgeY8CtLGD2DliS2PnPX/AIaUHEO63n3yQNOxBb1D+onqSfk6NGslvb0QFJsSu/GJ3vXpJwKuAkU6RGp1VtrJJJJICHK+kj4H4/OjRo0uJvBAyj//2Q==',
      'ability_warrior_innerrage': 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAkACQDASIAAhEBAxEB/8QAGwAAAwACAwAAAAAAAAAAAAAAAAUGBwgCAwT/xAAwEAACAgEDAgQFAwQDAAAAAAABAgMEEQAFEgYhBxQxURMiMkFhcYGRCCMkM6Gxwf/EABsBAAICAwEAAAAAAAAAAAAAAAQFAgMABgcB/8QALhEAAQIFAgIIBwAAAAAAAAAAAQIDAAQRITEFUUHwBhIiYXGRocETFDJCgbHR/9oADAMBAAIRAxEAPwCQ3TylbrvcdjSUCNaKH5QcB4S8c4x7gFG/OM++sybEbF7o2CO2B5lYnrzYOfnQlD/1nWtfj1DY23xUu3o1ZI7gS3E6thZA0ahjxzkZIIOcZ9cd9W/T3ixKnSNePZoqtjfJgZLwuOywU+CojTsR3YOeJCj78h+Ncs1PSnpmVYeY7RIH4NLknb3G5AjpzeprU2GXMpUSN7nH8i+3SuYzsccqkLVDzzLjOAiZP/OP50gETXrEUczKnnrKrKx9FVmyc/sG/ZdQuy771NR3i/bTeYd2tblmO7WvVjAtpmHZYpAT8JsABRhQQoBH20s8VOt6G5bbR27YGnX4w8xaV14tXJXgIOXqWX+5k+h5jUZbRHw8llJqD9w4ZJsb5xvQYNoaL1dco2UuoKXOAPeSa2J39It+nervDC5Juu8dYQQS2dy3Kaek0qMWFRcRRDsRj/Ue2jU14QeH9nqfpR9zO1bdZj8y0UclpC7FQq+nzjC5J7Y9cn76NFzLcgy6pszC00tQLoBQAUp4U9Y1EJWb0HkYcf1A9Ivuu3J1ns/Oy1OKNbcanPOowzDOoHfA5AN7AqffWEKdmeqk6wOVjsw/DkwPqXkGxn2yo/jV/wBIeMHUO1WaFQipfo1a3loaU6KkbxkEGJ2A5MMEgEnGMDHtIb9JXvXphtscUEMaO8FJCT8GPkzcFY93K5Oc4Y+2n+lS8zLN/KzABSPpPdXBtkZ2vm0YHqr63NYresp7VPbpbXMrL5+u7EDsriJmB/nUJWqX913FK1OtPbv3ZSsUUa5aR3bsAPyTq463lrXdnlqUpTLYS7V+KpXiqf4hJPI9sZ5d/YZ10+HvV6dGWH3OKlQ3O4kEkdOxMzDyYf63QDuSQcDlxIycfUdeyinGpYqQiqr0GK4p4D2Frwfqswl12qTwT+gD5RnboeOHw46cr9OLuu2JYA+PbaedQGnb6+GfVARxB+/EnRrVvqTqS9vu6vuF2QTSsqrykUZwBgAAABR+Bo0lV0R+OS6+521XNhmBhONpFOrCSUcJnUdwGI7/AK65meUzixyxLnPIdjkff9e2jRrd6QrBNob7juVmSvurfInm7MTSBRgD5CcD2Hf/AM0nkctGgwBhMdvv3OjRqttIAtzYRNZvzuY9NCnHYiZndwQ2OxHsPx+dGjRq4AQOVGsf/9k=',
      'ability_warrior_savageblow': 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAkACQDASIAAhEBAxEB/8QAGQAAAwEBAQAAAAAAAAAAAAAAAAYHCAUE/8QALxAAAgEDAwMCBQIHAAAAAAAAAQIDBAURAAYhEjFRBxMyQWFxgQhCFCIkM1KCof/EABkBAAIDAQAAAAAAAAAAAAAAAAMFAAECBP/EACQRAAEDAwQBBQAAAAAAAAAAAAEAAgMEESEFEkFRMRORocHw/9oADAMBAAIRAxEAPwDO22aSlu1SGlX3ZDy7dfMn1Y+e+G88Hzp9ktriwpa54DXRQN10gOA6g8lVJ7H/AIT99LGxqWOb+syImpmUV3R+0NwlQPCn4X+QOCeCdWewWGeqw0gHtgcFjjP38DTWo1c1DbRnb2Oj+yDyLXVlpBykOPbNNuayRWWghne5GKaqoqgYCTiPJdcd43TB6lPb7EYm+4rHNNaVua0kkU8c7UNziA+CdQSr4+XUAfyp860TXNS0MktJZFgqXrGDs0s5hArI/glgcciVkLxMMhHUhWOeCbg2tDco7nc7cpSa4W5fdp3Xpb3osSU7lDyHHT0HPODp1or5aqlcypO7NgebLmmmEbxZZIhrK6iDQwVlTAvVkrFKygnzgaNMXqPaKa2bqmFPH7dJVRRVlMpb4Y5UDhf9SSv40aUy6PKHkNOL9ogeCEx0ddJYauC6hqSmNP8A2oap8CpQ4DxtGMsyOMqcgDnOqftbcqbls1ZTUT1FLarY6R0dLIpCsjnKxvIMGRoxlQP3KoJ1mZ55qqrM9TK8srnLO5ySfvrZ/wCnnY1PcthWOtrZaineWIyKI0UNhpGOckHuMHPjp0spIIY4nySZdgDrk/H2jyvLzYLmWehZs1sjL0dYTqkAwQO4x2CjxqxbC2Wlyta1FTGLdTOWkgPQFmmYjh8dwmf8uTgdh36W8dlbctljino6XrnSUKHlkMpA57A8DnHOO51MN1etVs9L7TUxTSxXG5FD/CW0SZZZPk7nnoQfMHk/Iayx7ozdpsVhzQ7yEvesewtj2/c9PR7lvllt9VFRqIY5nZSYi7lWwAcDJYfjxo1kzdF+u25r9V3y9101bX1chkmmkOSST2GeyjsAOAMAaNMhrdWB5HsEH0GLnTqIqmSNeyuVGfGcaqlH+oX1OoaJKO33O30dOkSxQRxW6HECqoUBCyk9gO5P00aNKgUZc7cHrh6sbgojTXLfFzMB4McBSAH7+2q6nc0sk07yyu0kjsWZ2YksT3JJ7nRo1Si99qt8NXTtJI0gIfp/lI8D6fXRo0aii//Z',
      'classicon_evoker_augmentation': 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQIAHAAcAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAkACQDASIAAhEBAxEB/8QAGQAAAwEBAQAAAAAAAAAAAAAAAAYHBQQI/8QALxAAAQMDAwMCBQMFAAAAAAAAAQIDBAAFEQYSIQciMRNBUWFxkbEIFIEVJDJSU//EABgBAQADAQAAAAAAAAAAAAAAAAQCBQYD/8QAKBEAAQMBBwIHAAAAAAAAAAAAAQACAxEEEhMhMUFRBWEiM3GBodHx/9oADAMBAAIRAxEAPwCXdPZSm9SRXVKUVl9JKvJJKvP15qtQ02242cRdQy27Y/FUYM2fnagrQohLfjwf+gzkhQI7clF6PWuMu7jUTj60QLY16shrglagewJHuoq/FL3UTVl2m9RLuZZWzEWCyYKDhCWsJWkY8bs4Vu85rPzwm0TlrDSg171VzE+5GC7dNuukWW0n+kxrbIUscrdWPT3/AEJBUR9gc1PZXovKKo8YMrSO7cdwA+eaatNLRLaRZproW/6fqWmQokJXkZLOTwAryk/7Ap9+Me6MOMsSGm2Usv4OQpHBUPY/il2ejPATUo87STXZK4flxipEWS+02TnCHFJBPx4NFd5gztqFOQu5SQrscScfXng/KimYo5R8M8J56fTbfE0+uyXVh6Qw/JS8THWEO5SCMKyMEYPGOQR86VOr0y3J6jSJUaK5EiFlgqbWvesZaA5Pufeua2XZ6P6ailtZA43j81r3XTDWvJS7sxLEO6ulKTFcT/buYSANmO5Gce4I880OjYZsV2Q/PpJDr8dxuZWLpvVVsfsK7Tdo8pxMRZXEkMhO9tCjlSSCRkBXcOcglXnNXHSjsLWfSuRfblZ4ztwjzP2LFylgMCX2jCl8gbk5A3E+f5pO6afp71C7LVeNWvt6cs8U+o+64oKcW2nklGMpA4zuP2NN0jVVqvOmZsO02tMbTcOQ7AtMQjBSUt5MhXxWpbm45+Aolukil8nMgipGg7D147e6lAZC4Nep1qCHcbfc1xZdplNOJAwA3wR7EEZBHzBorUY1Vf7W0mC1LSGmxhtLjQXtHwBIOB54oqYxqaD5Ui2PkpJ0Ha493kNsy1u7SQOwgHGfpXoS2RoGip8KJY7bESt1AKpDyC47/l7EnA+1FFD6q5167XJdrIAIq7rb6xXmZNeb03L2PWt9tlL7BBAe35zuIOeCARjGKkd1t0eyaemWiEXDHj3iShsuK3KxsaPJ/miiiWImgG2SRI0AAgbFIJ3tuLDbriQpRVgK4BPnFFFFaVoFFXlf/9k=',
      'classicon_evoker_devastation': 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAkACQDASIAAhEBAxEB/8QAGwAAAgIDAQAAAAAAAAAAAAAAAAYEBwEDCAX/xAAtEAABBAEEAQIEBwEBAAAAAAABAgMEEQUABhIhMQdBExRhcQgVIiQyUaEjNP/EABkBAAIDAQAAAAAAAAAAAAAAAAQFAQMGB//EACwRAAEDAwIEBQQDAAAAAAAAAAECAxEABCEFMRJRYXEUIkGBkRUjMvBCseH/2gAMAwEAAhEDEQA/AOeN95iRmN1Tp631qS84Skf0PAFfQUNMWwNuOTmWcwmXHSlttbpDigkoKVFIUTVcbBPf9d1elxW2M27Ejy0wytqR/BaXEm+6PV2KOrXw+EGH2GxFnvJZZdQUSWR+sy1FRIbq+u+PXZJT40fZMKfUZ2SJP7+9M00vX3NNQp9afuLMJB5kzIHrA9NsiaUM/j2MLPxrjAhzmWmRLU6lw8HV/wAW1eLIHRF1yN+QL1MQ3Il5pthn5B5wMPOOR0pJaQmha1EEEuLN/a+qHWpmdwmXZcfl5p6K5OlJbRGgoWFtx1FACVHiSkhDY6okciKPWlrZ0ydj563GqUlav3HxEjkviCQmvPG766B0SPDLdB4fISR8Y6f5SoO6haNloOFK0wSBziQTg5APY9q35NvcsV1pMaS7jmFtJcbYioCG0pV2DQPf3Nn66NPrWVx01tEheIXLKkg/EZbDqexdX7Vfj20aZ/S7I5CjSg65qc5me9JmQyWGTGQiA5NGOcdLrbLjaTKx7tjwoji4n7VdA0kjTjt+M1ksXN3K46r8txEdZkSGkqSy0k0ER2Aqv3DiiOTh7SDfsNXltX002u4y1jclsQSEMrUtpuZkESnmisglJU0AOFi6cJruvNaU/wAW8iJh/T7C7bwceNEiOyXJDjUNsNsgI/QkJSALHIq7Pmr1jW7l9LZQDANdNuHbYXKVlErSPyMGBvOJE8p2nBIqlM5L+fi/HQW465IgtsNNeGAtC0qbH0ASkgHsAi/7Pgzd35GFIdhYFQx8BD5UhthIFkdBRI7Jr3vUrEvzZmNxzDsNx4wSr5fgsJ8k1yBSeRHI0bFafPS/0Tz+5XUyjjkRseo8lTJfJLaRfYA8qP26+ui3HQhCUztQShh24bUOJShk7gAbZA+BMwKSom7g8wHMrgvnpJ6L7Mt2LzFdcktUlSvblVkVfi9GulIu0/RjBNflk6ZLycpo06/HSrhy9wOHX+n76NQNRSMcX9VIsLlQnw89eA561nbO+ty5OCy4ma1j2nMwxjyxDjtoQG3eXJXYKuYrok9ax+JbFQZW0MHIWwApn4sdAT4CEK/SP80aNKkKJGa0OvWrLF6lDSAB59u3rz95qvfSjAY/I5XGQnkKSh+SG1KRXIDz1YI107M2/BmqTgn3Jf5ZGR/50yFJD3v/ANFA8lD6XX00aNErMkTWavXFMlBbMQmfeYnvUH0cxsZ/ZiX0/EZS5Ke4strIbaAWUhKQbIFJ9yeydGjRqtsDhFLtXec8e9n+Rr//2Q==',
      'classicon_evoker_preservation': 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAkACQDASIAAhEBAxEB/8QAGgAAAgMBAQAAAAAAAAAAAAAAAAYEBwgCA//EAC4QAAEDAwQBAwIFBQAAAAAAAAECAwQFBhEAEiExBxMiUUFxFDJCYYEIFSNikf/EABgBAAMBAQAAAAAAAAAAAAAAAAQFBgMA/8QAKhEAAQIEBAUEAwAAAAAAAAAAAQIRAAMEIQUxYYESIkFRkXGxweETFPD/2gAMAwEAAhEDEQA/AGK2abcHiPyaZUlTkuly1BuYclQfaKvbIT8qTkkjvkj669aNR3bUq153XDQ0qRToSVwkpJWlUhe5CHwTnI2qUoDrKzqJ5S/qIWm4JVsUW04b0OI8plSqkhQUtSTg7UDBRzn98Y61xC8hU02vMpr9GlUufUoe1XoOFbKF5O3AVlQGCfrxnU0uVOQsKSXSnr1D+/rnG07EJKFlEwgKU1ns/wAfcVt4srF30nyzRqjNqE14O1MLmJcdUr1lLGxwnPaik4/gfGtCeQ/Mts+OLjmUiDTnqzWHnvWqTgcCAhRHtQVYOcJwAOgP51mGqVurUZUd95/apTn+NS0jB/25+3emOybTrvkNt+Qlgsjf6r1RfQdrwJyolfWRkdkD9z1pivgHOhVmcPm+m0IKXE6ybJAUniWS2gFs8rAvaL9od5+Or1hf36oUSutyXVbXEb5CwMAHgtr245+B9tGlyjUfxpbsIUufErNdlNqJdltuKSgqP6UglPA+2jS792V1KfP1FmiSQkDn2dtoRah4G/EXM7KoFxQpMNbm5lmXuTITk5CVE+1RHW4Hnjo50pXzDFBuKRAjL9WRGw24pnhIIT7vqQedanqEptu369c1EpSozNPhPvMrPKnnEoURgdBI/McfUDWO6bVptbqDNOSFy1y3UqWMYW8Ses4zj6n7a7DZ89comoUGPYFi1nvdtvSJrH6aUiYCiW6jm5yy6As5tvvHVWqMy+DEjToUeK3TmsoLCSFOHAGV8kZwkflxnvTFYNZr/j2YKrDrNQTDSQ6uCt0lqSMjIUhXGCP1DkYHOrwg2XalNt6BQX6Kn8ehtT0mU2nc6y6oYAV1uSOykng4xyOa2vLxBW6y8pFt3DSpqyslpl9xcdfQGBvTtBPxnW8uvpVKKOIPk3Y7/fYwOvCMVkKSuVZBZ/lx21fLzGn6LKtW4KJArqYEJTc+Ol9BLAUcH5OPkEfxo1H8MUOfa3jChUKoMKjTY0ciS0t8O7XSoqVhSeCMnI+AQPpo0eJKGuB4EM11CkqICj/bw2vxYzkJcRbDao62y2prb7SkjBTj4wdVfcll2pa0lFVolBhRpr42h4JJLQAGAgZwn/mdGjQeOclBMWmxAtpcQVQrUKtCQbE3iXYEGPJhVWc+kuPJYWnJPeUnJPydLtvR2JdUjx32wtDvtOexkE5HweNGjUUUJ/HTWzd9eYRUoUeKo0b2i5aWSaZFKlFSvRRkns+0d6NGjV6lRAAB6D2ER6wOIx//2Q==',
      'spell_deathknight_bloodpresence': 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAkACQDASIAAhEBAxEB/8QAGgAAAgMBAQAAAAAAAAAAAAAAAAcEBQYIA//EAC4QAAICAAUDAgUDBQAAAAAAAAECAwQABQYRIRIxURMiBxQyQWEVcbEjUoGR4f/EABkBAAMBAQEAAAAAAAAAAAAAAAQFBgMCB//EACcRAAIBAwMCBgMAAAAAAAAAAAECEQADIQQSMSJBBQZhobHwI4HR/9oADAMBAAIRAxEAPwDmTTWSXs6zaKrXjkmtWJQFHVy7MfJ/k/vjqf4d6L09lWXxw7RZpmYBDzJK4j6ieQjDv43HfnzhLfC+wMvp3M1kAMkUHoxOOCC+68fnpDY2lvVdnT9TL9P6azaI6hzCyDZuJIEiqB3A9MOw26uNi44Hu27jCC5v1DkdhV8Anh1hTabLCSeDnt6esc+1MjVGktDZggr36LVM1tQTybQyMrMkb9DEBtwZATvz3UH/ADzf8UtFTaZsEwRtLTlP9GYKRvsOQwPKN5U8jf7jYlk5VrrMLUNmxqqZGXTNuWHL8ztRevMsjsFCEFgH2PSSW3457jGcGrc1zDIbWS6yZc3sSyzIvUwWzTkj2CyMR3jJdgAft24x0tl7HWKyTVrq4s3ZJbEnMZjHpxgzSbgu3aqtHXtWYVJ6iscrKCfOwP4wYl5rDXgvyxbMdm79sGGavuANT93SlHKkjBph6KrQT6Xhju34svq2bvpyWJUZwnREW5VQST7uP354BxqbVj4UGVql8Xc3sMSoIdkU+B9O+3A3/wB7YWencxEeVCjYf2NMXUgblGABDDz4I8E4gMXy/Oo7M0XQPXEhCPuGHVvupwLaSdy8Gn2rubUt3AJBAB+/fan3WyDKdR6OrtHWrVMtW4Za8EUvpxKIW2kDE+Opd+5PWfHHpmuYaR0dk8cUmUV7lWYLDHdAEoiIDBYiwIJPSrbdW/04V+bal/XMvfLKpkihhnElWKIdI6SAjKF8kBDzyennnHncSxlWjpadqukfr2I7iJMd5FdEkCtse3Dff+4fjGRtwnWf1Wikte/GBHMjgAfyPisrrOvQTUlv5Z1khZuqMhj9J7DBijzSZ3t+p6nUXRST352/nBgxFIUCamddeD6l2C8k1KylmjsNEGOyysAT37f8xqdK2JZcw+VlKyRdWwV0DdO4+2/btgwYG1WCSKqvA+tUVsiT8VdX85t0ststl616L/SXrxBHPu25bvjFWrVmxHK1ieSZ2SUs7sWYnbuScGDA2kJZZbOadeYEWzd22xA29sVUUakdiN3d3BDbe3bwPxgwYMOIrzJiZNf/2Q==',
      'spell_deathknight_frostpresence': 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAkACQDASIAAhEBAxEB/8QAGgAAAgMBAQAAAAAAAAAAAAAAAAYDBwgEBf/EAC4QAAIBAwQBAwIFBQEAAAAAAAECAwQFEQAGEiExBxNRFEEVIlJhgSMkMnGRkv/EABkBAAIDAQAAAAAAAAAAAAAAAAMEAAUGAv/EACQRAAEEAQMDBQAAAAAAAAAAAAEAAgMREgQhMSJRwQUTkdHh/9oADAMBAAIRAxEAPwDOuwNoXDdt5NFRGRqtlL82XKcywA5uThQck5PfWBk62RsLYe1NvWule2R0dTcoMqaklxzYji45/ctk9DCgdDPnVL+itzhtW0K66OaNYaPjR84IijVMzEusjhj24UlFbAyOWfGnvcu/5rbTWbYe0rjC25bvcA1bcEkCQUKs4X2ldhgtgcS46H5sZJGtXJD7cIINWf02lS8NNlPG6PTzY9dIIorU9PVTKHkelkICkMUxh+XFs5wD0evBI1mT1j9MDtGrragrVC1PCzUlVHDzUzYBEUnj2ye/PY68jvVtbW31uCks26J92VdTS0G3KpqClulVCZJXmaQe3FMAQJOB4O3LvH3yDlSpt/7grNl1O3981Yvn4ytbAxDqaqheNl4u+O+BZjhGGeJBU4ONBjkJuGQ5X57H4UDqOQ2WdYayupgyU1ZUQKW5FY5WUE/OAfPjRrpuNPFS1jwPlmX76NVT/TgHGnJ4Smtwrm2aKI+mdrpKi4w0cVZcqlKipmgMixxxooUhQCwP52wPl8+NNdzunoeZfZroLperhjC5maNSwPWDx5KPB+Os9arDYtTBJsyWgqBNLK9VOYFicYjaOBJQ5A7bsEYyMgnPYGFRi9vv8dXPEyr9QsziOTPJeQOVb4P21danWOjia0DpPKrXktfvwta223bX3p6U0tG1NFbrXBcWqKaniqAkQMMh9zkzfHIZJyW9w/xHebr6aendohpEsENZSTwJTx3JhHL7TgMEhaQEFulbHL7L/GqEu+64b3YZbVRPLSmnrVqaSKFSA6MixugAHRARGBJJIBz2BqekmS27OqKK90xkieUXOOCRv6pkjim4nOMpkN5P6l+dJRdcmQXT5sjTNrSR6lU9vpt3VX0Te5SShZYAT2iMOlx9sfHxjRrzt+PFHfI1jlDoaKmZDnOVMKkZ/fvv99GpNq2B5ACOGurld+x5ZI68Qh2KR/WMAT5/tm8/+Rpms9wklllsslPSPTQUP1UJaBWkjkJVjhiM4PIjj46HWe9GjR4BlEL7fSkrQWm02UFYKWWtShpKSiNGxIeCLi8uIHkHM+SOSjoYHnOkrdVRNXpR3SpctVV9hqJ6l/1yYZeX+8Af80aNMFoERrt4QmAByQlg/EmaaqkdnTjEpGP8VUADx8aNGjWZJNpql//Z',
      'spell_deathknight_unholypresence': 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAkACQDASIAAhEBAxEB/8QAGgAAAgMBAQAAAAAAAAAAAAAAAAcEBQgGAv/EAC0QAAIBAwQABQMDBQAAAAAAAAECAwQFEQAGEiEHFDFBURMiYQhSkSMyM0Jx/8QAGgEAAQUBAAAAAAAAAAAAAAAABQABAgMEBv/EACIRAQACAgEEAwEBAAAAAAAAAAEAAgMRBBITMUEhkdFRsf/aAAwDAQACEQMRAD8ASuwrBJW+Qlp0qHuNRV8Qo7dmI/tJPsckk+3vrU+wdqw2SztU0FVbZLvLxjZeEhpc9AoGUqWY+uR0Pg6TvhLUU1ptFdeZJEbyCeViQgcxJIebHJ77H2D0/wB+8aYW4t1XShay+HG2K5YNz3iuFbX1iy4ho4TJxECvx+4kDiWX4OOyNcly8uXk8i2MsVqCq/b9QNU7+RLHiMqUxeVNJW0EtBXO6p9GmnLxygtxLo7AemTkHHxjsazj+pvYrW67U10poZkp5k4I7L/kPRJf9rgEAj3GD847mwVe9Hl35br9W1NZRWCN6KiqpYvNupP9VgPuHJ0Qjk+eYQYGSNUFBdNxXDZlttG9btFuFtwR1aQszo1Vb5ocurFh2YyA3TDODkHicat4mLsWMm/P5v8Az1/ZbbB21aGk8zM5mq6WSSOnrqiBSxLLHMyjl6E9H8aNdFeLRDDWlFCAcR6jP8fjRo+ZSbq8gQnf7bkol2XS0lZcI7fDdbnUeYq54DIIYooV45UZJY5cr7ZJOcZ0w7/fvAuWaGaZbhcrzGAI2imkibmB1lgAQPT066zjSRsFfTtR19Dc+T09RIAvuyzLktN+cBgnH3Un31ROHsu5IGrYZo40njlcRvktHyDBkJ6IK9g6EPEL5myom/HveoOp1UsgzXu3Utu7fD2ikgBt1sgq5nSKjqxDz4MUkiLN2AeSlmGXbl1gE4jzXPw38Mra5ltNTVxVJ+ml1KxzeXaRSBAZMggFUfAPsvfqAM/bn8Qo7ttKssNuDW5Ke4pV0AgUxc4in05ITx+AImDN2Qpz2BqJR3K4Wzw3raSrjBjq6mGrjSo+6RJYxJxIB7xxYuCe+10jh26eldb9e/mOtnXz+yJuOro3vta0EKx05mYwJ+2MnKj+Do1zr1EaHDsCflj2fzo0QrRDW5YUQkejnkFMz9ZjrOS9fIII/wCHA1dteKxbXUW6X6NTT08yLAKiFZDEpzlVJGQPxo0allqL8kbIEqZ7xLBUq9JR0VJJG32vDFhgfnJJ714rqierqWqKmaSWV1AZmbJb7R2fz0NGjU61NRsZIaZfPI54nAyAdGjRqc1E/9k=',
      'spell_fire_firebolt02': 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAkACQDASIAAhEBAxEB/8QAHAAAAgICAwAAAAAAAAAAAAAAAAYICQUHAgME/8QAKhAAAQMDAwIFBQEAAAAAAAAAAQIDBAAFEQYSIQcxEyJBUWEIFDJxkVL/xAAXAQEBAQEAAAAAAAAAAAAAAAAGAwUE/8QAKhEAAQIFAwMCBwAAAAAAAAAAAQIDAAQRITEFQVESYXGRwRMUIoGhsfD/2gAMAwEAAhEDEQA/AI5aL0Jdr/OgOuMLcbnubg7kueUk5KgOdxPbNbEuf0wayblL+2KfBACytTZ2Ae2Rzkfz5rNfR1eIsO6t2p/wFF53epzJK0n/AAD2CSMHHuPmp3soadYBHYjAwaNfMTr846224E9Itata79qY7whfRLyss11NBXWK1qfFLU7/ANmrXVmiLpp23O26daCh9p4rMwKJDiccBPHPr/KRXWko9+3OasV67aEg3KPKcDSWgts4UpBKQpIJz8cHOfXmoEauiKRdn2QlBDHkKkJwDj1qmj6m4+tbDwotOc+t4pqOnMKlUzcubGgpTBvv7xg4twmRWy3HmSWUE5KW3VJBPvgUV5iMHGKKQwah56S6llaWvrUyItTjji9imEtbyRxz8jPoOeKnd006xWG72ZnfcUF1sbXg4QgpV2II/dV2aenTLddWZdvkeBJbVltwH8aZIl6etrKJUZx0SXXFF5e4BByfb3zzRvV9MW+6HWFlK+Rv5H6hRpi2piV+FMD6UnbI8euMRZPLvNqvlufitPDetvaN/lSr+96gn11it6Y1LdbXGhHxnlkSFLGdqiATgn9iuLHVq4W6xxodvlqckoXvceUvdnnOMK7eg4+TW/Vs2Pqd0mtlwvkO0Tbw+2sR9rwEgqH4N7uCVccjtzRtImJB4TU4Kg2tatxQkds5Fb/fcRKMS6Fsy7nUlduSknffaoPEQlEOPgFxzCjyaKa9UaXnW6+SIUm1vsONK2lCmyCP2KKaom0LSFBWfEZDuizCFlKWwQN6Kv3xCM4gNyHG0k4SspB9eDXay855UbjtznFFFaCwKQVaWoLoDGSggOSFBYBzzW0JSHbLpKyzLbLksOTFrDoS5gDafKRjsee9FFHtTJLjaTgn2MO9Jtcc+8Mt06kXdpm3qetdkmPOQ0KcekxC44s5UMlRVzwBRRRXKxpcmpsEtj88nvE3pp9LigFmleY//9k=',
      'spell_frost_frostbolt02': 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAkACQDASIAAhEBAxEB/8QAGwAAAgMBAQEAAAAAAAAAAAAAAAcEBggDAgX/xAAsEAABAwMDAwIGAwEAAAAAAAABAgMEAAURBhIhBzFRIkETFBVCYXEIFjLB/8QAGQEAAgMBAAAAAAAAAAAAAAAAAwYBBAUA/8QAIhEAAQQCAQQDAAAAAAAAAAAAAQACAyERMQQFEkGBIjJh/9oADAMBAAIRAxEAPwBs6D05onVmm7fcRpC1fGfi73mmUhtClhW0lsnjjBBB58+aqXWDozpWTMjXO12pmKqKfl3ohBaZfATkco7K5A3Dv79q+B/GvqNZZdka060h+NOjbpCVFCVNqV6RkEn0qJAx2Hfnmrdqy7S5dyfQ6+7DcdjnLIUUkbSSFDPBJyRzz47YpsigfJyDh3w8Zuj+e8ekGR7o21sLH/VLTVltFntRt4nfV0oc+qodbIbQtKykbFfcOO48UuPetBdYHrpeYsBE95z5VDRMdv4QJQv/ACtI7ZytIV3+40ir3DkQbk/FkxhGdbVtW0PtI7juayuq8A8aTIFIokEgyvMW4zIrZbjTJLKCclLbqkgnzgGiodFZClXro/fdS2/VLVv0zJQzOuSTESpe3kK7jKuBTDPVC8IY/r91mFciBNS6qQ+8VrK0p2KbyONucqHikM04tpYcbUpCgeCDgij4iyrcVEn91p8PqUnFx23hc4Ne3BWsLxLsmsdPtQ5KkMSAC6ytsgYWRzx4P/KzfqWyy4U95uV6ShRSSfapelLzJYlNOl8EoPCT22+4P4q9XdEDUNockQHkGSkYWhRBJI8eaYXNj6nBdOGgq7QIjVhJhadiyknsaKm3SM4xPdaeRtWFcgUUnviexxaRpWaOlFkoDb7jac4SspGfwa5iiihqF1YWpCvScZqZbJUmPJCmHltk+6TiiirMUj29pB8qMbVjL5nhL8pppbu3BVt5P7ooopj+1naGv//Z',
      'spell_holy_auraoflight': 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAkACQDASIAAhEBAxEB/8QAGgAAAwEBAQEAAAAAAAAAAAAAAAQGBwUIAv/EACwQAAIBAwQABQQBBQAAAAAAAAECAwQFEQAGEiEHEyIxQRQyUYEjM2FxorH/xAAZAQACAwEAAAAAAAAAAAAAAAAEBQIGBwP/xAAvEQABAgQDBgMJAAAAAAAAAAABAgMABBEhBTFBEhMiUWHwcYGhFBVCkbHBwtHh/9oADAMBAAIRAxEAPwDGtqWeCGjoqOoEc25KosLakpytSS39OT2xyOeJPRI7wD36O8LvDa5Wyyl993Snq6uWbzoIaAECJCo9JYgDHSkBVGMnvSr2naVuaLfe4KCCjqaWcU8VZxZCgZWypwQGwgKjonLde2kt2+Pe245XgtNFX3M8slyohjP7PZH61ZcRnSKS7A2UDTr493hk/MlY3bdkDT7mOFcLJ4c0/iOY4rDFQxW6aVoqyOVi01SynPns5bknM/cMcCMgFcjUnatt7iu9dc33bSQy2iKZogkRy0b4BMcbfAUEE/BBHvnOimrkulO1xhcyeY7NKflHJyQfx2TjVnaN4XKbZ9btwLS/Uw07tS1UsYPCJQWdSPYuoDFCc/KkEYxDD5tbag2NTSvj+6xKWeW2dlvM26Rju4dpXK13SSO310y0s380RjmZAynrPEex6wR8Yxo1y7Vva82L6ugqaj6mZap2eR15licZOT+SM6NPvdWHr4nE0Uc7awehvD1JBWqh1HIw5tzc+6qPbNbRUlTWVgFcIJ7fUs80dTEwP8ZjJyfUOiuGB7Ug6rn8N5rnWq9JFcrbypZKirtEvGWrt5UxDhIw6wTMuAwWQAepQTks2e9m1VcVy2ZQRyVV2b6evuCsBJSO33Mvwg6LBwOsEdnVzUbd2tYNlU5pGnrmt0dTJU131c0ctVUSOnmGUo4z6oz0ScYIOT2VOPtFlKFkUKbHryPyy5wFMyxDoCcvqL0PmD6R50a41VivM5tNSW8p+LMwBVlzjDD5Gf8Amdaz4RXqmuO5bTWpEF4VEaVkBwwjDngR39yMCe/74Peomy7LfdEbVsVfBbEq61lhjalmnMnBGkcLwyfSvH7j2zAZ7yLrwx2Ts6miptxU+4L7crvSVig08ZjpY0ZSGCyIvmMyt6TjkD0R0fZSww86NpCTSBg05Wwr33lCd48TrVVXarkSx1cfGZkKq0RUEdde3X60a+Kqgo7FVz0bQ2+4SSStNLNJKsZ5MSSuM/Ht1kZzjRrQm5FC0BVaV6/2HiMGbUkKU6ATpy9Yz7wwvFfZ5pzSTA5MiMsihlZR8EexGtl8TwLX4U2yCiHlR1NLTSyAHOTInmN/tIx/ejRqpYyorwthSrkq/EwNLXkQToSIibfXVdHfNh2umnkjpDTNM0YYgM8ssqsT+kUf4GnreBtaLybVlXrLcZppnOZCVGQBjAHyOhnB99GjVkwtCfYGrfAD53jrhHGHdq9AadIzG6XCtqa+WWWcliRk4H4H5GjRo1nz77u8VxHM6wgUpRJvH//Z',
      'spell_holy_devotionaura': 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAkACQDASIAAhEBAxEB/8QAGQAAAwEBAQAAAAAAAAAAAAAAAAYHBQQI/8QALRAAAQMDAwIEBgMBAAAAAAAAAQIDBAUGEQASIRMxByJBURQVIzJCcWFigeH/xAAXAQEBAQEAAAAAAAAAAAAAAAAFBAYD/8QALhEAAQIEBAMGBwAAAAAAAAAAAQIRAAMEIQUxQVESImEUFTJxgdEGE5GhweHw/9oADAMBAAIRAxEAPwCKRKC3ZNNYq1Si/NKvUHNsJpSVLSoqP3rHcn2T+Ryew5rtn2xWFRIcfxKgyZU+orWKfQIqwiRJbKQdqxwGWhyVK4wnvjsVuzL7cqk2ZIbhORZhqKINOejuj6bmFKQoA8pKUN4yD+Wrb4Kz3K2/WbrrKYrtXZdNGck9IdZaWjvJJzwD1AMJAztBPppjFq5UlYpqU8KCHtmzkfcjPO3V4Kwyi+ekz6kOsH9htgNoTfEihU2sXQzWZdCTQH2EJgQ5HRPw7LqGUoMVRThKkJVkJVx/U841OKkyLQt1MG/JzdWQ+8pCdqipbSjz9IkZTwdx9Oe2Nemr5q0GRaE6nrDUluSt1ooUkEEZ5JB/Xf315zmM1u6ocSkSmESaC9Idb6LSwlLezcyXt6vqLUkpBAJ9SMaiwurn0kwS0XSpwx0J288mPmDmDZidFKqJJmqsU3tmQNtvzrEir9u3LTKksUWVIlU6SBIjPxHFJQ4hXAJAPCuMEehGjT9azt4WfDkUBL0MpjSVhOV7sDA9xx/3Rp/uymXzKBB1gE4pUI5UhKgNd+sYXh9IqFMTGnRIipLlIuluTIaDRUemUKSpRTjsAFZJ4GrBYV8Ro9wXKqIpAZmTvjQhGMHc2hJIPtuSdKVNqlYuF9qswJTce2anHVHqrDHlebdVwdpHJJPmSrtnKTnsUpaRQLvmtR5aJMVK1IbeaUFBTYOQRtyMpzggdjorFaQImpnjJuF99QR0Yw1g9SFpXKNi/E22hB6gj6HWLRVLuTMaLTXk2KWpR4wBknOffUyi3zUYMigUChsR1S35KkPdRsLGHXN6vUYV5u/8a5nahKchPQ0RHmnnkblKUngNq53f6OMe+tGzLdgt0qZUkTEOXNIUtqO2gBYiIWAEqWgchSucewx6640MjtFVLCT4S7/2pyinFJ6aekXxDxWHrv0GZ94XriuiqT7nq70MRlx0zFobV0vuAwM99GmmnItuyYbdDnQYFRmpHUkvOP4857pH6AH+50a1vd01fMpQc38Q94x/beHlly3SMi2fX1ie2pc1XoagzBfT0XVKbW24nclSecpx7HT7c9pUOm0Fdfp0ZcV56Mh3oNuHooXvSMpSeRwSO/ro0aOlJEyhWFh2Fn0tCE9RlV0syyzm7a3EcvzF5FStyl9NpUeSAXdyclQx9v651oX/AAonhtCcl2tHSzMlslbkl4lxzB/AEnhPP7/nRo1J8OoSmlWsC/Nf0VFePrUqulyyeU5jTMRI5L78qQ4888tS1HJOe/A0aNGolEkuYsShIDAR/9k=',
      'spell_holy_guardianspirit': 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAkACQDASIAAhEBAxEB/8QAGAAAAwEBAAAAAAAAAAAAAAAAAAYHCAX/xAAwEAABAwMDAwIFAwUBAAAAAAABAgMEBQYRAAcSITFBEyIIFFFhgTJCcSMkQ2SRwf/EABoBAAIDAQEAAAAAAAAAAAAAAAQFAQMGAAL/xAAnEQACAgEDAgUFAAAAAAAAAAABAgADEQQhQRIxBRNxseFRYXLB0f/aAAwDAQACEQMRAD8AjO19vG9NyaLbz7rhRUJgElfL3emMqcOT54g9fqdbvrFsba0Cyn41UoVCg2/EZKnQ9HQEIQB+pRIyT98lRP31i/4Ultr39tv1CQAXyOuOoZXjWod+plEXGotOuSY3Ho8mWr5suIQpCgllRTyKwUpSFEHmf04ByNaLxFmsuVVOABmIWtWlMkZJnBsW69oLVteS7YIZFNlSnkrfLKy444MEtq9QcikAp4jsQcjzqH/EbtNAcpDu5thR0CkukLqkBgZTFUoAl5vH+PJwoftPUdOybe9zwZzdwQ7bbQ1RnqwlqEARj0WW0pQroO5AJ5dyFddUn4eb4qEGW3AqP9zAX/TcS6MpPP2qCh55DI0N09SgjcmeS1lFhcnbPb7bf2ZniTalDbLUSfLjNlXIpadUkE/XAP2GjTrvNarFm7l1mhMIKYSH/WhdCcx3AFt9T3wlQH8g6NcNOCMxoL8jImwrC2z24sGTPuu32pFQmtOcIzkuR6nyqMAOcMAHJSo9VAnx21zt5YAutbFMlPlmDKbkMl5sZPLilCgnxyyF/wA4A86l8O46m1sPcHORWI0qRJmFiW5GEhhtnCG1ICiMtqKvbyUoHPVIVjGnewLop9yWdGROkwzVm+CajBekpYX6zY4Jkx1qBSeaQAtKgQfOrdKRYxJyfWZ3xJb61Dhu3I4x87SE1fbep2raFSaqsfEiHcAZQoJwHWCyBzH0SStv85B6jT/sbRXV1IMekpCZcdSElQ9q89ErB88VgfwR40x7mMt1un/LMsFw/Mn1i3xUW1A81kqSMcuownPhSiPcDpq2at2RT4sZ95KSmNMGcDph1I9wz1wS2j8HRNVYpqJMG1OrOpZVJ32Pt+p2L42Xp+48imXC8lKHUU5qMvKsElBV/wCKA/GjVWtOrRnos1htaG1xJz0d1tSgkoUlWf8AhBB/OjStrb1Yhe0eUpWa1JbBx9RMpb0QGKRsRT4cMFLEliAt5Bxha3VPPLV2780J6/QY0uQaBTG6NUaoWC64yzHCGnFEtc3Xktlwp7KUkKJTnKQcEg4GjRqUYhTg8CSgG35N7iX7aa2qXBoEKlNocciSKcxUCh1XLi+p1YWpPT92fd3JwPAA0z3RGbptpIkw+TbkSdCU2Qf9lKCD9QUrUNGjVlLscAmA6lF8xmxv8TNPxcVOp0PeqczSKnNgtSIsd91DD6kJU4UcSogHvhKRn7aNGjWr0VanToSOBLXA6j6mf//Z',
      'spell_holy_holybolt': 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAkACQDASIAAhEBAxEB/8QAGgAAAgMBAQAAAAAAAAAAAAAAAAcEBggFCf/EAC0QAAEDAgUCBQQDAQAAAAAAAAECAwQAEQUGByExEkETFCJRYQgVMnEjJCWh/8QAGgEAAgMBAQAAAAAAAAAAAAAAAgYAAwUEAf/EACoRAAIBAwIEBQUBAAAAAAAAAAECAwAEEQUhEjFBUWFxoeHwEyIyQpHx/9oADAMBAAIRAxEAPwC/4LlTT/VTSmHBiw8ODzkJKErZCUqUoJ5ChwsHe53vzsareGaUTcs5YwPAcGyvhM90TC3ir063WWyd3BfuR2HHYUvfpTjuLywmbhGa/BxGPJWHcNcaHSpNxYCw6lHuFX2Nxato5ftikFqRMYUJKEgFwjpKre4pBlga7uns1kOVOTkEA8x4fcAQQQcNzOCKYVc28InwMH+j29RSYa0xh4TgeMSU4XFVIcbLERCWgfDudze17271mfMOh2MycyuvhK4UMq8SQt0psi53sdrD98V6ITIrRZKbWHsKRH1GN/4H25mR5GE4u77yG+pSfdXya8uIrjRnDRyflgHOSc5Pz/aOCVL8FHTJG46cqyjmCHppgM1GFJb8+thoJdeHUepe996KWGPxmomNTIzEzzrTTykpkFJSXQD+RB3F6KaY9NDICZXJPXiI9Ky3veFiPpjatUfSWpiFhMJUaZJkSEq60R3YVghaieooWLEgb83HtWxcFWttpKX3EqdUOpR4pVaf4ZgmSMmQXlKQ7OcioWoqNgm6RwOw/wCmuvhGavMvhXmWgp+yUhJuSL7/AKpWXUEsLx3lO7nOM8vPYDJ9K1pLZ7q3VYxsoxnv7Uyn3EK/i6wlSuPml7qLlwYowvrbuLHrRc2Pz7Vz8z51Yi4o20ZKAgEhvpWLgjvarHgWZGMYj+E4Wy9a6CD+Y+KC91S01NmtnyD+p6Ej5t3oILS4seGZRnvWNNS9OYbGaXR9qYBUgKPoAubnniindq7h6F5sBS6W/wCun0ED0+pVFSCa+SNVDHYd6vZrZjxFRv4Ugc2anZrOU47gkMBYQ22FBB2HF+eai5b1GzOw+PDktAtoX0ko78X55oorUls7d4mZkBOT08q5Y7mZcKrEDFVbOef8yvOSh5tLbhdbIdQkhafSDsb019KdR8zLw6EXHo7hcQFKKmz+W4vzsdqKKDVLK3WwVlQA57eFS1nkeZgzE1K1I1AzFOx9txxyOhSIyEehs+rcm5uTvvRRRV1tGpiUkdBXHIxDnev/2Q==',
      'spell_holy_magicalsentry': 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAkACQDASIAAhEBAxEB/8QAGgAAAgMBAQAAAAAAAAAAAAAAAAYEBQcCAf/EAC0QAAEEAQMCBQQBBQAAAAAAAAECAwQFEQAGIRIxBxNBUWEUFSKRIzJCUnGB/8QAGwEAAgIDAQAAAAAAAAAAAAAABQYBBwACAwT/xAAqEQACAgEDAwMCBwAAAAAAAAABAgMRIQAEMQUSQVFhgSKRExRxscHR8P/aAAwDAQACEQMRAD8AQJtJsHaQRFlV1nc2iGWypl8BiMjqT1ZynlfcY1An7skuMeRBi1VUyRgNwYoScexUcnTDSXD17s2A5aUcGfYpQmFXOvBSC4EpJ63D2CG08qV649zqC1V7YTYB1ciTIrYlP9fMlJQUrkrW55aShP8AahJBOPX51cKBFQBxZHz9qrHHjVTNMhlb8wrMyk+e4Y9BYAuwBiybHgkVm2qmPbvFybuqPVrzx5qlFaz8dh+zp7kQNu1FIuv3G67cNH80LVEQlxIx3CgrkazxusqV0ltJj38exlQowlstsMq8taErAUHCsAgqBwEjnTBOaqYRsK1t6R9gadSw+24S47UurSFIWk91MKzjHdJB9cZmoncHx7UP4v8A3347+FppABIwAPAXtI44NBrzgHk2Bmgcc3mzQs7hkoq1vSImctrWjpUR8j30afZmw6VxaXk2kWQl1PUlxk5QoZI4Jxnto0Ln2qtIzDs58qb+cacIOubRI1UuxoVwf6H7DV/tyfF3pHrV0z7tJa18FxtDC09cF1pKSXCTjLfUM9QUCk/HGuaGysLRtpNDtd+VIio8l9CFebGdjOHqLKwcKA6gVJ5JGTzqx8GoDI8PrU/Y3Zz85kREIStSAon8ggEenHUs+wA9dRpu5WtrUrm3aqXFlS5C+qTJS0ktoJGClv8AzVjus8DsPfRaKHuHagz9PPGRbe9Wao+eM8K24KtO8EMfdTUATQAyWJIzWcA5vg+nl3WWVXBVLe8PPstKhxtdgltZzI6VAobU4onCSrH4gc99dxm1OxX7qShNBBt0rdkMw1rdsJzRUeCpXDbZ9+M44B1dKr5E7w2hVU6JDitJUJZkOhSUxmSSPNWc/k44RhI5PSDjSTv3xCX9A5SwZ76oqUfyPOgB6TjsDj+hHHCB/wB1ukaBfACkg1xXr5yfk4xgXqIVl3LCGFM2QTZP0gijnuBNjF2RQqgL0r7yvhOtW/LjfRRY7CY8WOjs00nOB8nJJJ9SdGkGytFyZanVck8caNLk/X9qkjKpwD6aftv0z8KJUA4Gtr3BvC2qfCzb9PWJjxGJUJb0hbaSHHSSQQVZ7HAyBjOBnjSH4YLVb7yjJsD56XHUhSTwCCeRx+v9aNGsimkUwgMc95PvQxf6aGxRImzmdRRzn5Onfxp31fWVzIr3HGGIURWGo7KClAITjJGTk44+BwMaxGwmSJDq1uudSl9/1o0aFdZ3MybWJFYgUDV693QoY1hBCjgah6NGjSho/r//2Q==',
      'spell_holy_wordfortitude': 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAkACQDASIAAhEBAxEB/8QAGgAAAgMBAQAAAAAAAAAAAAAAAAcDBQYECP/EADEQAAEDAwIEAwYHAQAAAAAAAAECAwQABREGIRIxQVEHMnETFCJhkeEIFSRSYoGCsf/EABgBAAMBAQAAAAAAAAAAAAAAAAMEBQEC/8QAKBEAAQMDAwIGAwAAAAAAAAAAAQACAwQRIRIxQVFxExQyQmGBwdHw/9oADAMBAAIRAxEAPwD0bpOBbnrbHlWfCI3sgmO0lISGkAY2HX5VeN2xDbSm3N/anCsnuMAegFTWNm2mKh63LAYKfhSOSU/KqXW14VHZbYaDhdkq4W0oI4gnqoE8j0B7+lPDVM/QFFjgZSM1Hf8AsqrtGnNLxtQMyrU46XYxUhKg/wASFuAYIPVJG/rvWr/LlSHUu8WCN1HmDS2kIRZ2GpsWNcWy4pIfDuCEJHLkPMNiCD0piW+/suWD395Q4m8JcKeRVtuO+Qcj1o1TA6MAtN+ESkqWVNy7hc180po+5S0PXqyW2fJQ2Gw7IZCl8IzgZ/s0Uu9Z3TUT99cctjbIjlI2cGVZ653/AOUVjaFxFynbTnItbutT4cuz3w6n3VxuN7ogNLUPhJGPv9KpNXpmOagYky0laHiEFKcJCCndSBk8j5gc9T2phWm6Q5qDEtKkJDQHxJ3A7iuHW9oS/AcebaW44kBZSgBRBByFAHmUnfHUZFbTTiObItdLV0bpWEhL3UoZtdoclPtz40ZpABLq0lGM5SOfPfA+9dvghb7jJsc++3h1LEC6ECHDcTsGknzn1JOPryIrL2ixXnxC1am13J51enrO8TMIzh9z9gV1Jz/lPYkCnHe7ctxlpiMsRgygJQ2kYSUgbAdh8qdrJQ1ogvk7/HT7/Cm0bHQN8WTPRRptVlUkccuIs9DxdOlFLy8XqXEuLsdER9sIONkeb+R7Z7dsUUAU8hHrVDzLTnSr/wDDy+qboGDcXUIDzkNpauEYGVI4j9TWvgvOLEp9w8aylHPluqiikJN3Hsj3Opo7qN1tu2zo8CE2hiO6266pCEgDjJyVbdSd6sF/qLfl3fbFFFcg3AJSfvkbxb9LzX4++LmptDa2Zs1nh2d5hcFt9S5cYuOFSlLB34hthIooorpzjfdHpo2mFuOF/9k=',
      'spell_monk_brewmaster_spec': 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAkACQDASIAAhEBAxEB/8QAGQAAAwEBAQAAAAAAAAAAAAAAAAYHBQQD/8QALBAAAgEDAwMDBAEFAAAAAAAAAQIDBAURABIhBhNBByIxMlFhcRQVFiNCgf/EABgBAAMBAQAAAAAAAAAAAAAAAAMEBQYC/8QAKxEAAQQBAwEFCQAAAAAAAAAAAQACAxEhBAUxQRJRcZHwExZCYYGCscHR/9oADAMBAAIRAxEAPwCNWqh71BLUNVBJIwXmyNxckZ+SeM/fnz5OlyoVYL/BDAXWKd0WVIxuO48BgPuMg/8ANdVmq4Oy08hQU8e2R2cBxuYZSNI/95CBnLcIDng8njglulNf6aut7i3zdwhJKhj/AIy3zlgoycZ+kaTc28I0LS0m1tWFaya7f27doLXHESwMFVCveqJMnJRnI5ZhjdnPOecaRbklPBcq2OlgqKeCOdlWGoYGSMA/SxHBIPGfOn65PBVCS6VlTaK2oibdV75TLBMxBUS4OCr88KBtOOc6x6ymo771S1WkcT1Ne6mKipEHbLBQPp3HG4rnlgPd840Ky15J4rJvF+Hh1RiC8YFJy9KOhrXeOlf6hdeoLtbp5ZyVgpCwUJtXaWx5I5/RXRriqetrj6esvTlKi1dYoM1z21AKw1LkkxArlW2J21JHGQQPjRrOz6PdJ5HSQzENPFEVXSrHHd59Uy0wNFOblI9jV43DMB7G24Pg7VB4++Br3vNXGYiEGZGcqrBuAf1r06QoKi71VZXVMDx26GJVnCqMSysSI15B93yc/OFOum8ULW2aelp6CmR+x3zOchjFhgUO4kKSc/TgnjVp7mmbsk57vXrIXcZ7LKAWn0RDW114ktd/oY6u2Q22apamrldEgKw7433pgpvJQBvO4DyNMnS1S1ZUtT2CyWrpxVpGjkno4XeqZCMMomkYkFs8kYPjOsr0wma71PVkbsyUVRbYZlDzs5TszxKF5JONpOA3gA+NXvqOwm00FLUWWipLh0o8MaydpRlTj3sWHO78+NZnetxGml9kW5cBWaHFnHBJ4qunKf2/Ttkdbzj8qAP6ZSVrGotUymnYkYkjJZWBwQcZGjVn7lopMw2mnlWkySoLbTz+OdGp3vFr/hOPmM/VVDtW3OyQPM/1SVIIrbbunrdSL24ZaCO4y/eSeZTuYn8ABQPA/ZJf+iekbHeprlcrlStO9HbWBiZz2p09w7ci+VyQwIwwIBBGNGjTm6zSRxl7HEHOfuIUSMA8ql+l1k6dmr6/o+Dpy2UVAtr392njb+SSzbWzKxLYIOPnWv15SQdL9IHp60IY6ExgbXYs3uPPJ0aNYXWSPfqGBxJsgmyTmucp7TgCQjpX6UauFS1LKkUccbDZnLZz8n86NGjWtghY6MEhBc4glf/Z',
      'spell_monk_mistweaver_spec': 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAkACQDASIAAhEBAxEB/8QAGwAAAQUBAQAAAAAAAAAAAAAAAAMEBQYHCAH/xAArEAACAgIBBAEDBAIDAAAAAAABAgMEBRESAAYTITEHIlEUFTJBFmEzQlL/xAAaAQABBQEAAAAAAAAAAAAAAAAFAAIDBAYB/8QAKBEAAgECBQMDBQAAAAAAAAAAAQIRACEDEhMxYQRR8BRxsTJBUoHR/9oADAMBAAIRAxEAPwDm5xGsYEXkhhc8/IzbknPzsn5/3odM57PmqmQNLNIrrGiNtwu9/H5J1631d8T2nDcjhu5Ozk6+Emn0kFaNZJmVTxkkBb0sakMN+2Yq3FTxJFz7YhxmMSpjf3G6tbHwmOSri7EkazSmSQ+R7CDi+18eyBzB9D0OhTYqouZqzeqiLnbfzc732rNO2u1c7dBSepYx1W4vjja1HxaTY2RFGdF21v8ACj/syj30h3hawEufipYRYRi8NWWpDxHP9SwLM8rMP5cpGPseiANaGh1ote5n7fc89LEUKOOopXjjuNdqDV0MQD5efJ5A7bCxgn0P6+7q4YLtqv3523J29/jcnbsktpGNzE0Y4K2QjRipO+B9qeR8ZYBiP5evTB1QDQ1pqP1oVyHET2I9pP6tbaa5vmzOThkKCeBvg7EWh8f610dSHdFatju4b1CGjNVjrzGNY8rGVtDXrcir6Un50NjWvZ+ejq3I7UTER9PxWifTnN5A0V7SmgrrYoxNLVtxy8S8ayFjG7AbQDySEPyj/wDLNrWrfNZMFqGOJpJ7jyRKzpCHm3K4VAI/iJCTryP7begH9N0/jwfa/a2B/WVakFeg1dE/euPJrPkZdSEjbseS/ai7DHj7XXTaHLxYmhVpdv13wU84apenliFjIWQxZ9kKxEDjkGBfkwZgOOk6ENlxGzR7zas6xXHcvltyIv59r8xTXuNMDPh79ytnJ7fgtSyz/po2l1LX4xEhWjViqmRFDIW4+Tlo7JHkOAzVXCVLcOdls36Xc1YVpaspSeCwYybtcqPwBGST9p17A97U7Pxj43L17hgFF8Rj5Ky1FLWnWu8u1YbA4MXDbL8m2fSqNcV/p/Rz7ZyOKxUljxU1tr3MRnyRNLIqNO/viJGXSjfrQ30tTDUwhnz+UtXCQxhmTzHnPztUR3f3f3AvdmXqrBjoYat6aGCFsJXsGKPmSq8pI2b4bet69+tD10dUjuq1k+783PnrdWGGexoP+ni8avoaDEfnQAJHzrfR13Mfyp2ogsXrTvpl23Vp9kduyUL2Sp2M7F5bc8NohlCyH7Ix/FFOhsgcjoe+pHPVoMV9OYc5VjAyE4USTD7Cy+XXHScQF/sgfJJJ30dHUHVMdYCaq9a7HqFE2moftXMXsl3RbiMi1hbsRV+UKjcSAkaTly1/yN87/rqc+pdu32tmu14+3rM+PEsVi05SQsWkjKwqW5b5DgDsHY2zfno6OmqACSOKSgKxjtXPmVqtDkJY0t2gA2/56+ff9Do6OjoiCaNLcCv/2Q==',
      'spell_monk_windwalker_spec': 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAkACQDASIAAhEBAxEB/8QAGwAAAgIDAQAAAAAAAAAAAAAAAAUHCAMEBgL/xAAqEAACAgIBAwMEAwADAAAAAAABAgMEBRESAAYhEyIxB0FRYRQVcQgj8P/EABkBAAIDAQAAAAAAAAAAAAAAAAMEAAECBf/EACYRAAIBAgMIAwAAAAAAAAAAAAECABEhEjFBAwQTFFGxwfAi0eH/2gAMAwEAAhEDEQA/AK64Xs/M5vHxZLGyU7gmkKOjW0jmWX5KkORve97B8jZ+x6dSfT/IVb9LF5OhkcPdmARTZgYRW5NbKwuRovvSgDYJIPgb677/AI7dtV6GKk7rzbIa8/F4a80qiLiG0sjIT7mLjSggn44gk9SjkvrFiO5sT/SJSSQx2DJOmSqSRVpoUbjySUlWilik4nmBscCdD7O8NKWFzFMTVqTYSt13CQX8XVvmWOpDDRryB0UyEiV5FSuFAHKUcHP7Ab8DeG99Oe5ljhsRYC9QryooH9myV257IOxIVPnwfAPz1P8Ahc/2v2jk2ymOjxxa3cfuNp33PLRqWPJSGIsFMoWOVPU3oGX2j3EF/nO+u0PqLWbH1o7cFkOy7twPVnrsycto5HzxPLipLa0SpG+rChvk4zkutkOUpvkjfwWQnxiX5OcLlZhUsH0w48EAjw2ta2PHjo62O68Nc7dzk+LyKiKSM8kLSK/qRnyjhl2rAjR2D0dAZQDYQoJIli8xk8fg50joTWHGNWtSpRwDlM8/oKG9Ej4cKxUOBuMAkFS3IKux+5RZjnjkpw4vH0oHMMaDmgnjlX1XnkU822OReZW9QMUPLWuXJ9q91C13HiLAlSxKuEtuRKwb07DK0bk7Hyq7b/B0r7Tu3LcclbF2oqSwMsgUgaWPRG1AI0wHnkCD8jeiR10X3apqp/cvuJJvFFow9uB2k699XqdCtUngyOJt2WxKSxigI+XFEYRMwT2pHyb3P4AUcU4cmJj3Gd1w5K5YrZWqKUrTxQ3baJ6aS2dbjaVR4WYcQFm0JNggk+V6Tmp6ZlloXqcP/e9if+PFGi+0j7Kx95I1sj28tgjpHjMvDZ7X7oeZOUhpep6ildkh+UfIkE+1wNEeTyAOx1nljmfesvmQfeuUl3N9sdv96R4/KX60H82Csalg+mgLPHLIOWtaHIabQA1y6OoW7n78vQXa642y7hqkL2CkgAExQFh8fI8A/sdHRG4anDaBXjOMWVZxFa1YxmQjuUpWinry7jcfIIP/AIH/AE9b3bmQsU8/C0BVVl5Qug2FKN4I8fjfj8aHR0dLbJiGz1je0UFTUaeZixd2zUwuUWCTiZxFXdvuE2xIH+60f0T+etb+fZWi9BJOEE8ivKF8F+O+IJ/A5E6/Pno6OqDNgF9PM1hXEbajtPVOpHNGzMzDTa8a/A/XR0dHSxJrGABSf//Z',
      'spell_nature_healingtouch': 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAkACQDASIAAhEBAxEB/8QAGgAAAwEBAQEAAAAAAAAAAAAAAAUHBggBBP/EAC0QAAEDAwIFAwQCAwAAAAAAAAECAwQABREGMQcSEyFRQWFxIiNCgQgyFIKR/8QAGAEAAwEBAAAAAAAAAAAAAAAAAwUGBAL/xAAlEQABAwQCAQQDAAAAAAAAAAABAAIEAxEhMQUSQRNRYXGRsfD/2gAMAwEAAhEDEQA/AObdM6Fut8loUhLjzris4GVKUc7+SavWg+D6igR3WQ84gjJAyM+opx/HDTEqZckTkSEx3GAOieYhQJ7cw7egz/0VReM19uemLU5DtkSRFDiOk5cFhKM5/FPqCfIGfitsidQ42n3tcqdnSHhnZ5sPhe2TRFm0jaZN6nSGVMwGVvvdNQP9Uk8mM7k4HesAxw7n63iWl69PwbY/KYU4qQ+gJBPMVA4GBkcwT7gd6yFlUIlnn3Kc44+uX9mM04SouryC4tWdwkco/wBseaq3B62v3/Sl0RNnrdajnCGFgFKXFDmC0H8TkKChsQfNI4/MulTG9m7vr9pfFmufXFMNxkb+j+FytqiLOsmop9uhy3kNNPrSC08oJVg45hjfOBRW44i25hnVUltHJgY2/dFUjo2U4FYjFlWuEM53T+jXb6+93SgoQ30zlKyfp+e2T47UsvcprUYcuVzku9Fo4W86cpbHhOf7LO2B8natraYFpn6TasMC62xbhIdeSt0pCsHbm9s7bfNfLM4ZTZxS7e7pHiQWfqaHUSG0A98pSPXHr61Jc3RkyZZaxhLRrCneSbXr1rAHqP4qW3KLJv0mOYMRTKUANRG+5KkZJOf3klW3c5qqWNyToTQLk1PIzIkqS4gk8yVBCSM99wSo4+KdWhfDzT9inqZkplFlsB95wj7oByGx4TnGR61HeOXEi03xmC3ZFzEcrB/zOscJ5/xCR4AHp22xWrieHqR5ArSNDwjRIDqbhUJyNed+6lurL+ZN9kPvOkrWok4A3zRU4vU3qXFxWSf3RT98wlxsqJsO4BKo1vvM9MVl5LvKsjcU51RxD1bc2ENTrq46iOyllsYx9KQcZxufc0UURpwspA72SyBfLlMhBqQ+VIQOw2/Z81hNWT5XXWkOYGdhRRXFYnojRWj1dJNb4TUtpTrq1hXPjsR4Ht70UUUvToBf/9k=',
      'spell_nature_healingwavegreater': 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAkACQDASIAAhEBAxEB/8QAGQAAAwEBAQAAAAAAAAAAAAAAAAYHBQgC/8QALRAAAQMDAwMDAwQDAAAAAAAAAQIDBAUGEQAHIRIxQQgTIhRRYRYjNIFCUnH/xAAZAQEBAQADAAAAAAAAAAAAAAAEBgUBAwf/xAAwEQABAgQEAwQLAAAAAAAAAAABAhEAAwQhBRIxQVFhsRNxgZEUIjJSYpKhwdHh8P/aAAwDAQACEQMRAD8AhmzdoJvS9Y8GU8n6MKVJklxZ6loTys57n8/902J9RVQoNxsQbaolMj2tFf8A4rkYe7Jb7FSl5yklPbp7cd/LNQbotbY2l0RcylyKtVapGaecQHEo9pnqJKjkZOSThPYgZPfU13TgWBeF3R5m17UqAqprQlyly0hCWXlK6cNkEjpyRx2GeMDjV7iGcDsZLEIuXIALOS9wzCySzMCzbgSpKjnIZ/79wwO3net873XBI2uTJiC44qI7zSlApEdLSW1LcUchOACerwSQPA10LDte2bB2xi0Suy/caRFDB+nCm0l08rcQkHKnFK/yVngAcDgz/b2inam2VU6HEclVSqSEolVR+MplkgD4NtlXPQPkckfI4IHbS/uldFYeoEq46nKie9TUiNGiOH4reJwVBIPPGV4H2GcDUDWYvLrC6x6tsqWtwGt9NH0D+GPiBq501MikUANy9+Z4W01d9mjdapCqq0mUtqrTsfBLwbUoEA8Y78fjxo1yxWLquKrTlTKhW577xASFF4gJSOwABAAH2HGjQvR5x0yD5j9XHSEjCapr1Sh3AAeFobd1ajJ3H3imqocZ98TpKItMj9OFBsYQ2nB7HAyc/cnVq2v22traeR+oLylMVa4Y6f24kchUeCojutw/EuYPA8eAe+lr09igWVEq2795dLCUoWxQYxUA7NeUD1qaB8Jx09eOkFSucpxr3YNTqV8UW+burHSptQRGhMOqP08NS1KWVJz2ICUjPclX51o4lONTWLTKYoci+4+9g97avwjnFZs2XSqIOUAByNSTZh598P1w7mIulS4ESPGEdbfvoZ95PvuJQQQtOU/IAg8DgjOo/wCoiRGbodBpbpdM8uvzPkMe205jg/lRHVrctmNAc3/o1thxt52n052LlKuHJJStZRnzjqI/rUn3Zqztc3HrMp5xRbTJUyyM5CG0fFIGPGBocxXa1gSR7IcnjsB1PK0BwKgVKUhSVHKRmY8SSOjebHaKVZPp3gXHbEKsndyyYhlNJcMcyMrZJAPQvJBChnBGNGti1dhrUh0OONwK1U4VceQHlxIQb6Y6FAFKFlSTlfk44GceMk1WS8KmrQFJllj8LxRGcAWeIJdFXqFZqSn6hIU6W0paaR2Q02kYShCeyUgdgNUqbUJNv7A2nBpqg21W6hKmzsjJcWy4lDac/wCgHOPJ8+NGjUyLANHTWJCggHTMOhhe2XlyV7xUOcp5SpH1nuFZPJV0qVz/AGNMHprtymXbug47XG1yEwmV1FLeR0OuoysBYxynq5IGM6NGk0iQagPy6wuUkCZb3fzDDupcdYdvSY8ZrqVOHqUELUkZyfAOjRo160FFACUlgIxzrH//2Q==',
      'spell_nature_lightning': 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAkACQDASIAAhEBAxEB/8QAHAAAAgICAwAAAAAAAAAAAAAAAAUEBgcIAQID/8QAKxAAAQMDAgQGAgMAAAAAAAAAAQIDBAAFEQYhBxITMRQiQVFhgRZxJDKh/8QAGQEAAgMBAAAAAAAAAAAAAAAABAUBAgYD/8QAJxEAAQQBAgYBBQAAAAAAAAAAAQACAxEEEiEFEzFBUYHwYXGRwdH/2gAMAwEAAhEDEQA/ANNEDfemlptE65r6cCI/KWNyllsrI+hvUNpoOgJQPOe2/epcR24WmZ1I70iJIQSnmbWUKT8ZGDTnCibG4OkZqb88Lk8kimndXnTfCHW92YVLTYX4sRG65E0eHbA9TleMj5FZOgRNEcJdH+OmJtuoNXPpUG+isPMxAexO+MgfFIuGvGd+Fo+4aS1fGn361yVJUCiYUPN+YFQC1Z2OO1W+BYuH/EfR2oLvG01+JiJHIZuku5HwrbmdupnAyrt5Qf1W1djGLHMnL0xbU5tG+wsk6uvUALN5nPlkDJTTL3rv+6Ppa8aq1A7er29cHCoFeMbAbfVFL7zb3Lfc34bwShbSyk4VkH5B9Qe4PqKKzT8nIDiAAnscMTWBrRsFcNA8MtQauh+MtTTCI6VFKnpbgYaJGOyl7H6rLWueDcKDoy03XVmobfb71zuRXHGFB9qSlIy2oqR2WBkfOB61Ju8+1weGT9k15OscaY1HQu2RbQSHmyE5CXOXKcE4Hv3J2Fa53K8SMrjRpkoRDylLTrvNgj9bZHvTN2TFitbqqgezQbH3PX8f1K2DJy3Op1CzRHj569rN+neH+k9EaeTrjW8pq+WlT3RgQLc55ZrwHN5lE5CEgbg43IFUDihxPuGrQ1AajtWiyxj/ABbTEPLGa7+bHqo57mqki8zvx2Rb3JK1x1vIdDZVsF4I5se+Ns+1IVHO5oTiHH5H0WnetuwaPoBsD5PUo3GwyCTK7UfKZvXJ95LfXIcKEBKSsAnlycD/AGilfMaKz54g4mz1R/LCaXq4S5TvWfdK1r7k0sJKjk0UVGdK98xDioiaA3YLu4ohsIH9e9eRNFFDTE2rtXFFFFcFZf/Z',
      'spell_nature_lightningshield': 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAkACQDASIAAhEBAxEB/8QAGgAAAgMBAQAAAAAAAAAAAAAAAAcEBQYDCP/EAC8QAAIBAwMDAgQFBQAAAAAAAAECAwQFEQAGIQcSMRNRFiJhcRQyQUKBIzORocH/xAAaAQACAgMAAAAAAAAAAAAAAAACBAUGAAED/8QAKBEAAQIFAgUFAQAAAAAAAAAAAQIDAAQRITEFcRIiUWGBMkGh0fCx/9oADAMBAAIRAxEAPwBP9Oto2jc9BUQG5U9FVU1O9WzyxuYvSRf6gftGQwHIIzn766m87A2RDK1BRz7kr5YU7I6xXp6VHDZLlDhnUgL8nb5H59aroUam121jHQQvTy09S1XK7HvjCwuDH4/cecHz24486Sm/LtT3HdVwrIbZS0gnmMpRMt2lucDJPHOf51edXmnGGAEUSCBgdRjr4O/vCa0OOOradWSlNCBuO16WxX+xtqXqLtjdixQdRLEoq4mIjuluhCfKTx6kK4yB7qeQBxnJO6j6bbFu+3a3d9j3FS1dqiOHgp+/vhnbwrllBVeR+nA99ebD5LKAAfr407ulsEw6E3+fuh7TeEASQEksYVKY9uSck4HjJx4jdHn5hbyZcqHDi4raNLCpfnZUQSQO198eCIWO6qKH4grFpkjWNJCgCnjjg49/vo1Gu/pNcJXcKpdixAJH+hwPto0E21xvrVQXJ/YiVKCDQi/7vDi6YXG4TgOpkhtVXVtTyBmHc0jxFAuM/MuMEnB5A5Gk1f6Ge2XSttlxR1q6GZ6eVW8hkJX/AJq8tFxkiSCZairpKmnftDA4ABHhcck458ga3XUPaqbxtts3NZ5vVvDUIa6KFZmqI48r+IwBkuoXDqMnAD84On9SUqZl0uNitLH7iMmOBmbKx6V2xTmHXcH4hLU8L1E8dPECzysEUD3Jxp0pcH290zo7dA7mS4Vc9SPTyA8YAiQsfYhCf5+uofTjphJNUR3G4TU7UOEd50mDiJWGQgCn+8w8DPyg9zY4zK6yXen+KoIaalkjpKOD04qV8IhVFJVVA/b4H+dL6IyJTimHhgRikoefS0bhPMrYYG5MKW9zia5SyFe3J/Lnx9NGulxu0tVVNOZSSwGSVAyfoAOB9NGkJmZ4nVEOe/QfcPrNVE1HzBa5nqIZaeTBUKJlIHKsMLx9x5+w1sNl7qvNgvFJTW6dEjEqkdyAkE5Oc+QdGjTenrUU3OawpMJCkOJULUr56xf7x33uCoBYy08aAmCKGOALHCpOWKKOAzfqfPOlZerhWVFUkss7s4OQc+D76NGg1JRDASDaC09CUyhIFybxWS1TM5Powj3wmjRo1Xo6ACP/2Q==',
      'spell_nature_starfall': 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAkACQDASIAAhEBAxEB/8QAHAAAAgEFAQAAAAAAAAAAAAAAAAgEAQMFBgcJ/8QAMBAAAQMDAwIEBAYDAAAAAAAAAQIDBAAFEQYSITFRBxNBYQhCUoEiIzIzcbGhwdH/xAAZAQACAwEAAAAAAAAAAAAAAAACBAADBQH/xAAmEQACAQMCBQUBAAAAAAAAAAABAgADESEEEjFBUWGhBRNSgcGx/9oADAMBAAIRAxEAPwBVWrai82xUm3oxMjpAeZHzj6h7/wB1gthSvY4kpwcE45FTbS7cYEhM+HvQUHlaBxjsf+UxejfCyD4pabg6ns0dq3z1rw9GShSUPBLiUObCs4WvH4sZCQVde20umpahA7nYw49D3H7DNmGOMXqyWabPneTGbKjnAWMgfzV/bDuspcN9xqNOLhS1KJ2tO+gC/pPZQ+/enVieCsfTenbpdlQlMxmoUiU5G2qDiXAlSUjjOVY5yk8e4NKJrnRc62TFLhW94Q0MturWscp3pByr0HXH94JxQPp0FIGkd2Tf88c4w9FfZUobnnNRuNvl2+UqLLZU06nqD6juO496KyLGprpHYbjLW28llOxBdSFFKfQZ7Cik9un+RH1FcSNbJcpmQl2E64wsfubDxjPXHSnb+CW4PSGp2+AG2kI/NmeWhkOrKjknCRu4CR3zzSPQ3XIEwOlKkuNnoR/g+1dF0jr2fbnGbrLcfdtEB1CmLel8obLw5SjA9MjduOTgY5pvT1qa6d6NQ5PDtDRNzZa09P0LC0pUg7knoRSUfHBpa82G7HUlskPORJSt8rbghsHgZB6AnjA4PrXW9BeOEVzR9nuN2ukdJksPKCHGyXHVJJO1ShhKClONxPB9Oa0X4yfEPR+oPCpqEha1Xh2SDES0Ry1tBK1ZGQghQx0OfvVWnp1aLOORFiR4/klbfRwDa8StxxDiys5QT1CRx9qKj0UgWPWVzot1iQrtZbFc34TDMl9PkvKZBSHNpKAojP6sJGSOpya1e/w2rdc240crLShkhRz8xH+qKK2vU0UICBmd6yl7us2TCtcRx0eVDaKGQABgFaj9+TWKfkPv5Lrq1k88miisdna9rwqmWzLFFFFVwJ//2Q==',
      'spell_shadow_deathcoil': 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAkACQDASIAAhEBAxEB/8QAGgAAAgMBAQAAAAAAAAAAAAAAAAcEBQYDCP/EACsQAAEEAQMDBAICAwEAAAAAAAECAwQFEQAGEgchMRMiQVEUYRWRCEJxgf/EABkBAQEBAAMAAAAAAAAAAAAAAAQFAgEDBv/EACwRAAIBAgQEAwkAAAAAAAAAAAECAwARBBIhMQVBYYETIpEyM1FyocHR4fH/2gAMAwEAAhEDEQA/APOK9vFylpJxj8TJVxTxR3cSleOR+/r+tPK82dtWqnTN+x2PSmqiLfgQXMJYVJU3hCePlSiogBA8kjUvZu06pzo9tLd1uc19RDeM1tgkqTgqWSeP3jB+c8dK663/AGU9USTIj8LCDem2jLeVltlIQhLUcNEDASEDuD3yf+68eJJuISlVYhULA9bnb0Av0NQkWSaUlyQo+oJ/VWl/c7q2FZSts31bUvTm1h1an20vOsFxIWGzxVxx7gR5wDj9at9l2W296SUUNjVxmpUkKwgIwl88T3b+ULBA7A8SPrSvv7eff3U26tnjJsJzyn33T/spR+B8ADAA+ABqE2p1pxDjDzjLragttbaylSFA5BBHgg+Dp8vDY5E08rfEXGvrW58JFKTbTqK0u59rQY9u43+M0CB3Qs8VIPgpP9aNMxpEfftVW7imsp/kHI3ozVBHZbza1pKu32AD/wC6NTU4jLEMkhNxoee1GRMUihc+1a/pKsbM25eUW4Xr0UdjLhQK92Ejg4t5/l7m1Dv5CU5GfI1z3rQbJstvdZLqvgQ5FrIuBVQAEc3BLw12bz3C3JCl9x54/Wq/rDNvYX+Ou0IKVPvhuwZD8wnDvJCC4wUFPhOfHz7BpH+nuqdZKrnXLYTLCzElTDqltl2b59Qg4AcAXkqOMA57DXOBg8ZTNnsb6675WGvcAXqxDIkUQXcb+v4qx6mNbeb3q43UtfhxlQI4eZbax+NLSwEvNqScYIdSeWPBKsardlbcXua1dh/zFVUMsRlyZEyxf9JpptOM/tSjnsB+9b3pr00kbn29v38mAqy3PB4MV8VM4ZL5PJx0KCuLmAUkZPFXLz3zpaXVVOpbWVU2rLbMuI6WpDfJDobWnyMglJIzg4+cj71VilV1aKNtV0vvyBvbnv8A2sNvmOxpo7/ds+nc6v2pR1RtIsWAhZnKUB+Stxa1qWEjPEZVgAnOANGsZddS91WdrIn2NkVvPKB4tNoQhACQOKUnx4zgfJOjQ48A2UeIgZuZudTXTkNWdBv7cUjadXVSX2n4se2hvspcQSUKbcTxx38e451uOoO4JttuXbImtsLUhyYnnxPJXqxwhRUc9zxPY/ofWjRoeLhjjkuot7dFi3I+b7VFRJVTbV6h0dW2mJFYjR1NqaKkuDg2wMcwc4Vx9w+cnSQuXDHlLbbHtDisAknHfRo1W4YAVY8zY97Cnr7te9ZyVOkLfWokZyfA0aNGrQUWpAUWr//Z',
      'spell_shadow_metamorphosis': 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAkACQDASIAAhEBAxEB/8QAGgAAAgMBAQAAAAAAAAAAAAAAAAcEBQYIAf/EAC0QAAIBAwMDAwQBBQEAAAAAAAECAwQFEQASIQYTMQdBURQicYEVMjNSYZGx/8QAGQEBAAMBAQAAAAAAAAAAAAAAAwIEBQEG/8QAKREAAQMDAgQGAwAAAAAAAAAAAQACAwQRIUFhEhQjMRMiMnGBwTOR4f/aAAwDAQACEQMRAD8A5Cp6KR3ZJMxsvlGQ7v2PYfnVlWRJHYY43hWOVqhtuAQdoHJwfAzqZQ3OKroIPr1pZ2pZlIB3CcIDng+GQf4nxjW7n9OL7f8A01PVlNGauKGd1dowXdV3E5OPz8eNZlTWNic3xcC9vnRegoKMSRSOjI9Ns72x74IH0lj06I0vNOs4UhyVUHjkjjP71B+mlkqZIftEuT9pIUZ9xzps+m3pfU9WXIT2eVqtYYu5K2xz28ezMQADx4+PzqbZ+iK64ddR2wWmiq7khnnMVRIOy0aEbt3IztznzpYquJ1S6IHzAXI/aOahkFC12gcdzYgZOdsJKxUdTKm+OnmdT7qhI0a2vVkNfX3mWsqKaFO5/bipwO3EgJUIvngY/fn30avhjysctANvpZ1TF9LLUGMo7oFcJjBbIOR8ZxyNNv0fvSV3TFfYKejraaqmh2ySw1E7tPkhRGkKMA5/qJLeAD54Gl5HZKmCldp4SzQRrI8R4P3LvC8e2CGb8qPfTb9ALrbalaS2SR0dur8SKk8qyLHKoOXZ2RgxwSBjPA45BzpHUDHACXP8SwVji+0Ztp7rXUdZXdNSy3GNTcrf/D0v1FHRpJTwSmONQYt6YBmChmKkZYfHA0o+revEvPV9Q38RS2i3xW+eigpYG27e6py7vjcxJPk58ae/VNXYLJ0tV19VeOmJIGqwk0dpFQZnO7jG5iOWAzxnnjXNFVNJ1R1fdbhBb44O5K8phjG1ACTmMewyRhfg4GmZRwCbjjaA49zbKnV1koj4S7A00Wcudxrqqq7kTSxxBQsahfCjxo1spqWmtccCVF0WjWoiWohDw5Ekb8q4+Afj2IOjVrkt1kc046Kd0vcZq2krZ544meeYo/B8GCQH3/0P+DVF03UyL07PURkxVFNcYpIZo2Kuu9CrDIPggD/mjRqdSemxdpB1XKZa62prb5TCsmkqY4u7OI5HYqXSNmUkZ+Rr304kEVqq5RFGzSVCI24Z47Ux/wDef0NGjR0f5R8pa30Kgv19rJ0t6SJBtgpO2n2nhe47fPyx0aNGoue6/dG1jbDC/9k=',
      'spell_shadow_rainoffire': 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAkACQDASIAAhEBAxEB/8QAGwAAAgIDAQAAAAAAAAAAAAAAAAcFCAEGCQT/xAAwEAABAwMCBAQFBAMAAAAAAAABAgMEBQYRAAcSITFBEyJRYQgUI0JxFRZSkVOxwf/EABkBAAMBAQEAAAAAAAAAAAAAAAMEBQYBAv/EAC0RAAECBAQDBwUAAAAAAAAAAAECAwAEESEFEjFBImFxEyMyUYGx8AYUQpGh/9oADAMBAAIRAxEAPwCvm32013X2t1+mRHXG0ed55wHGSfXue/8AvW3XFb1v7TU8Jmoaq11q5NIdwpqKfXhz5iPfkNM2wPiBtW1Np2qExDcRUWeI5CCUuE582UkYPT+tVnuGtzLluuTXJ7q31POcbilfaM8vxrOj7mdX3pKUDUaV5V3B3p0jXBDUkopQgVNADWppurl8vG2WVt/fm7FTlz4za5gZKQ++8vgbbJzhI7DkCcDsM6ZFbpFC2SoMiBDktVS85LX1ZCE/SgJP8SeZWeg6H2A1NWFvzaW3u0EOh0CkSJdbUpTkovKCGvFUfMrI5kcIGAPbPfSrdh3jvBdM2pNspjMSX1OrWoFLLCT2H4Hc6DNErHfEIZGo09OnLfSDspUh1dE1N6GtSrmTeg/ULuRXasJT625b6C64VueG4pPEo9ScHro0z5ly2DZD37diUX9c+XH1ppWMOOfdj25DRplM/MKSC1LKKdjYW2sbiEly7WY55gA72r/aQuLdtOoVhXJQbZQCp11zk22kdSTrFVXGeW3TKRGPyrKuHjAJXIVnHGr/AINTt/XW08P29bw8GnIUApSRgvqHLJ9vQae3wj7JzpMqJetdhtfJ444rT6TlRyCHCCMY9B+emvS5t1DfbOpufCka+vygGpgky1KNEtsGyfEo78hGn7P7AVy4Wo1duFt2DSeILDJQfFfSD0H8QfU692+24NOoEaVZVohiK3HBamuxQEgq/wACCOiU/cepPLpy1Y/4gr8p9r2lJp6HnETFNlDYRhIXkdAc5wM9tc862VzaopmOhTzjrhwlIyVEnUuWYTic6XnlZkN6D8a79aU59bRzM61JdqRTMaAbnyiGW5xKKiDk89GmfRNqJMimMyJ8yNDddHEG3V8Jx6/jr/WjVxWMSSSRn94QTgE+sBWXXpC+gpArSEHzhLuPN3APfXR2o3PUqFtNHkU0MMqZpzRaHCcI8uMDno0ag/Vbi23GshpWo9oNhDaXG05xXjHsIpFu3dlerVRWqozlvFOOHJ6ZGTqc2Dt+lym01aVH8eUfFVlZyBw9APY99GjRJ4BjCKNcOmlo0qQF4wpKrhKSQPK+0Ql5VuqS7ilOuTHEnIACOQAwOQHYaNGjViXYaDSeEaDaE3n3Q4riOvmY/9k=',
      'spell_shadow_shadowwordpain': 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAkACQDASIAAhEBAxEB/8QAGgAAAwADAQAAAAAAAAAAAAAAAAYHAwQIAv/EAC0QAAEDAgYCAQQBBQEAAAAAAAECAwQFEQAGBxIhMRNRYRQiMkFxCCORocHR/8QAGQEAAwEBAQAAAAAAAAAAAAAABQYHAwEE/8QAMBEAAQIEBAIIBwEAAAAAAAAAAQIRAAMEIQUSMVEGQRMiI2FxcpGhFDJigcHC0eH/2gAMAwEAAhEDEQA/AMOg0V+v0iCqoNSJYQEqR5D9iRbo39EHv/uHzPGq2nmnL7lLnOP1StRhdcOmteRbJtcBajZKO+ib/GPOl1XiR4E6f9X5Y0SKqU6kJspI2/oJt0PVsc+u6eZqzNlSs56yxEjpogkvINNceV5XWhy48Vk3UoWPZva9r4icmjpMTxCbMr1FEtJAAdgSolgSzv4C+pIihYsqao5Ao5UsPuRtb0vrziwUP+ozTbMjCItQhVmiuFW3etlLrSNxsCVIN7E8dfvC/qlldim0J/MWWSzU4MtSvIoHzMvNrHKSB2L24NiD6xHMjZHq2Z6/HyzlqmRY7kxBRUZ63DI+lb4K7g8JtcDjknojHQOjuXZGVIebshz58KTV4wZdTIZdV/cYVdKSUK/BXIPzcesEcQoMPwWZ0lCsghiqWS7pzAZjZwxO5LX2Mcwuqn0K1SJhJdn2Y+N+b6M7htWhOW59SXCd+l0zhzUJeUC6y5IYSTYcbULAJHAv/wCYMOlXzbNpNXmQAyzODTyk75TfkUn2kG/43ubfJwYPGqnrOZMkEH6lf2GEcHqVfpdfKP1isaO1Kl1LK77jlDVEEhkxX0pF96FDb/jnr+cJGYNJlafZI8rWcqoqTUpaIBa3BqIsLPZTckgcfkffGDSfO1dy7T3JFdprkcPuBCfK1t3Ok9gEeuyOvi+GjUul1TUanImUqUkUpx2Oy8xIWEGOtIcC3GbnhRCtosCSVfGFFHxNDiSkFQRJWpyXCgSNA5B/3R4F1crJVCcmyTe+7aEcr7uPSFYx6HRtU8vtZIq7NJ8/lokya04lQccZUB5lX+0qVuJPd+OcPFIyhTtPa9mbN0jMcuuVKrMFofUJCXFWO5XxyQkDgWAxLMhaPqYqFMdWxUqU6h5oImvJCTd1KlELCvtuCgNWTY/ff+KNrlVUQ2m4L0ll5aYpCpAIRfiylG3AuT/u2NMRUmZPl0dNNzhQZZYZlAKcAm9n5PyAaMqCkRVT5cqYwAclr6XN23J/DvEJqzs2r1SVNKBBKnVDxvN3J5/IH9j+cGMCK/l9m6KpU4qX7khMYqcCU/oKPW73bjBhyCJqAEiWWHcT7w+JxPBm69TfzEewsI0NI6pOm1iZS6g+qdDaQXm25H3bHN6RuB7BsT8Yu+XEmuGdlWouLcp7TrclkhW1xlxNlIUlQ9Hq9+O74MGBXFyRKqZhQGygENyNrjvhP4f7fA1Lm9Yh2JufmG8bWnlHixcjT6mpT8uV9apttclwueENuqKdgPCeXF9e8R7UqsTnM0MwFOILEuQYzwKASWwAbAnq57t6GDBjx8O9viU8zLs7PysNI0lLUjC6pSSxt7qSIjdMhNSWC44pYIVbgj0D6+cGDBisgBojq1HMY//Z',
    };
    var SPEC_DEFS = {
      '死亡骑士': [
        { key: 'blood', name: '鲜血', role: 'tank', icon: 'spell_deathknight_bloodpresence', strong: ['鲜血打击', '心脏打击', '灵界打击', '鲜血符文', '符文分流', '吸血鬼之血'], weak: ['死亡之握', '亡者复生', '凋零缠绕'] },
        { key: 'frost', name: '冰霜', role: 'dps', icon: 'spell_deathknight_frostpresence', strong: ['冰霜打击', '湮灭', '冰霜之柱', '凛风冲击', '冰霜疫病'], weak: ['寒冰锁链', '冰冷触摸'] },
        { key: 'unholy', name: '邪恶', role: 'dps', icon: 'spell_deathknight_unholypresence', strong: ['天灾打击', '暗影打击', '召唤石像鬼', '邪恶虫群', '枯萎凋零'], weak: ['凋零缠绕', '死亡缠绕', '爆发'] }
      ],
      '德鲁伊': [
        { key: 'balance', name: '平衡', role: 'dps', icon: 'spell_nature_starfall', strong: ['星火术', '月火术', '枭兽形态', '星辰坠落', '飓风', '日蚀', '月蚀'], weak: ['虫群', '愤怒', '纠缠根须'] },
        { key: 'feral', name: '野性', role: 'tank', icon: 'ability_druid_catform', strong: ['裂伤', '撕碎', '割伤', '横扫', '重殴', '凶猛撕咬', '低吼', '熊形态', '猎豹形态'], weak: ['爪击', '槌击'] },
        { key: 'restoration', name: '恢复', role: 'heal', icon: 'spell_nature_healingtouch', strong: ['回春术', '滋养', '生命绽放', '野性成长', '宁静', '树皮术', '迅捷治愈'], weak: ['愈合', '百花齐放', '自然迅捷'] }
      ],
      '猎人': [
        { key: 'beastmastery', name: '兽王', role: 'dps', icon: 'ability_hunter_beasttaming', strong: ['狂野怒火', '野兽之心', '胁迫', '召唤雄鹰', '杀戮命令', '野兽守护'], weak: ['召唤宠物', '治疗宠物', '宠物'] },
        { key: 'marksmanship', name: '射击', role: 'dps', icon: 'ability_hunter_focusedaim', strong: ['瞄准射击', '奇美拉射击', '稳固射击', '准备就绪', '多重射击'], weak: ['奥术射击', '猎人印记', '急速射击'] },
        { key: 'survival', name: '生存', role: 'dps', icon: 'ability_hunter_swiftstrike', strong: ['爆炸射击', '黑箭', '陷阱发射器', '陆行鸟踢击', '猛禽一击', '猫鼬撕咬'], weak: ['毒蛇钉刺', '陷阱', '屠戮'] }
      ],
      '法师': [
        { key: 'arcane', name: '奥术', role: 'dps', icon: 'spell_holy_magicalsentry', strong: ['奥术冲击', '奥术弹幕', '奥术强化', '奥术愤怒', '气定神闲'], weak: ['奥术飞弹', '奥术智慧', '法术偷取', '镜像'] },
        { key: 'fire', name: '火焰', role: 'dps', icon: 'spell_fire_firebolt02', strong: ['火球术', '炎爆术', '热力迸发', '点燃', '烈焰风暴', '活动炸弹', '燃烧', '灼烧'], weak: ['火焰冲击'] },
        { key: 'frost', name: '冰霜', role: 'dps', icon: 'spell_frost_frostbolt02', strong: ['寒冰箭', '冰枪术', '寒冰护体', '冰冻之脉', '暴风雪', '寒冰屏障', '冰霜新星'], weak: ['冰锥术', '霜寒刺骨'] }
      ],
      '武僧': [
        { key: 'brewmaster', name: '酒仙', role: 'tank', icon: 'spell_monk_brewmaster_spec', strong: ['醉酿投', '幻灭踢', '金钟罩', '醉拳', '活血酒', '火焰之息', '玄牛之赐'], weak: ['猛虎掌', '幻灭猛击'] },
        { key: 'mistweaver', name: '织雾', role: 'heal', icon: 'spell_monk_mistweaver_spec', strong: ['氤氲之雾', '抚慰之雾', '升腾之雾', '雷光聚神茶', '复苏之雾', '作茧缚命', '还魂术'], weak: ['猛虎掌'] },
        { key: 'windwalker', name: '踏风', role: 'dps', icon: 'spell_monk_windwalker_spec', strong: ['旭日东升踢', '怒雷破', '轮回之触', '万佛朝宗', '风火雷电', '升龙霸', '移花接木'], weak: ['幻灭踢', '怒雷'] }
      ],
      '圣骑士': [
        { key: 'holy', name: '神圣', role: 'heal', icon: 'spell_holy_holybolt', strong: ['圣光术', '圣疗术', '神圣震击', '圣光道标', '神圣之光', '黎明圣光'], weak: ['圣光闪现', '神圣恳求', '神圣祈祷'] },
        { key: 'protection', name: '防护', role: 'tank', icon: 'spell_holy_devotionaura', strong: ['正义盾击', '公正之盾', '复仇者之盾', '神圣之盾', '盾牌格挡', '保护祝福'], weak: ['奉献', '神圣守卫', '远古列王守卫'] },
        { key: 'retribution', name: '惩戒', role: 'dps', icon: 'spell_holy_auraoflight', strong: ['十字军打击', '神圣风暴', '命令圣印', '命令审判', '愤怒之锤', '公正之锤', '神圣打击', '愤怒审判'], weak: ['制裁之锤', '复仇之怒', '驱邪术'] }
      ],
      '牧师': [
        { key: 'discipline', name: '戒律', role: 'heal', icon: 'spell_holy_wordfortitude', strong: ['痛苦压制', '能量灌注', '精神专注', '苦修', '真言术：盾'], weak: ['真言术：韧', '神圣新星', '心灵专注'] },
        { key: 'holy', name: '神圣', role: 'heal', icon: 'spell_holy_guardianspirit', strong: ['强效治疗术', '治疗祷言', '治疗之环', '光明之泉', '圣言术：静', '神圣化身'], weak: ['次级治疗术', '治疗术', '恢复', '快速治疗'] },
        { key: 'shadow', name: '暗影', role: 'dps', icon: 'spell_shadow_shadowwordpain', strong: ['暗言术：痛', '暗言术：灭', '精神鞭笞', '心灵震爆', '吸血鬼的拥抱', '暗影形态', '噬灵疫病'], weak: ['心灵惊骇', '精神分流', '暗影恶魔'] }
      ],
      '潜行者': [
        { key: 'assassination', name: '刺杀', role: 'dps', icon: 'ability_rogue_eviscerate', strong: ['毁伤', '毒伤', '锁喉', '致命毒药', '冷血', '毒化', '仇杀'], weak: ['速效毒药', '割裂', '淬毒'] },
        { key: 'combat', name: '战斗', role: 'dps', icon: 'ability_backstab', strong: ['邪恶攻击', '剑刃乱舞', '冲动', '杀戮盛宴', '还击'], weak: ['剔骨', '切割', '剑专精', '锤专精'] },
        { key: 'subtlety', name: '敏锐', role: 'dps', icon: 'ability_stealth', strong: ['暗影步', '伺机待发', '预谋', '暗影之舞', '伏击', '背刺'], weak: ['潜行', '出血', '消失', '暗影斗篷'] }
      ],
      '萨满祭司': [
        { key: 'elemental', name: '元素', role: 'dps', icon: 'spell_nature_lightning', strong: ['熔岩爆裂', '雷霆风暴', '元素掌握', '元素冲击', '地震术', '闪电链'], weak: ['闪电箭', '烈焰震击', '火元素图腾', '熔岩图腾'] },
        { key: 'enhancement', name: '增强', role: 'dps', icon: 'spell_nature_lightningshield', strong: ['风暴打击', '风怒武器', '漩涡武器', '熔岩猛击', '野性狼魂'], weak: ['乱舞', '风剪', '风暴之怒'] },
        { key: 'restoration', name: '恢复', role: 'heal', icon: 'spell_nature_healingwavegreater', strong: ['治疗波', '次级治疗波', '激流', '治疗链', '大地之盾', '法力之潮图腾'], weak: ['水之护盾', '自然迅捷', '治疗之涌'] }
      ],
      '术士': [
        { key: 'affliction', name: '痛苦', role: 'dps', icon: 'spell_shadow_deathcoil', strong: ['腐蚀术', '痛苦无常', '痛苦诅咒', '吸取生命', '生命虹吸', '痛苦灾祸', '腐蚀之种'], weak: ['灵魂汲取', '恐惧', '暗影掌握'] },
        { key: 'demonology', name: '恶魔学识', role: 'dps', icon: 'spell_shadow_metamorphosis', strong: ['召唤恶魔卫士', '恶魔卫士', '恶魔形态', '恶魔增效', '恶魔支配', '召唤地狱火', '召唤恶魔'], weak: ['灵魂链接', '魔典', '恶魔之怒'] },
        { key: 'destruction', name: '毁灭', role: 'dps', icon: 'spell_shadow_rainoffire', strong: ['暗影箭', '烧尽', '献祭', '混乱之箭', '灵魂之火', '燃烧', '火焰之雨', '暗影烈焰'], weak: ['灼热之痛', '灾祸'] }
      ],
      '战士': [
        { key: 'arms', name: '武器', role: 'dps', icon: 'ability_warrior_savageblow', strong: ['致死打击', '撕裂', '压制', '斩杀', '破甲攻击', '横扫攻击', '反击风暴'], weak: ['战斗怒吼', '断筋', '巨人打击'] },
        { key: 'fury', name: '狂暴', role: 'dps', icon: 'ability_warrior_innerrage', strong: ['嗜血', '暴怒', '狂乱', '死亡之愿', '鲁莽', '血涌'], weak: ['英勇打击', '旋风斩', '猛击', '顺劈斩'] },
        { key: 'protection', name: '防护', role: 'tank', icon: 'ability_warrior_defensivestance', strong: ['盾牌猛击', '盾牌格挡', '盾墙', '复仇', '雷霆一击', '盾击', '震荡猛击'], weak: ['嘲讽', '防御姿态', '盾牌反伤'] }
      ],
      '恶魔猎手': [
        { key: 'havoc', name: '浩劫', role: 'dps', icon: 'ability_demonhunter_specdps', strong: ['混乱打击', '恶魔之咬', '眼棱', '刃舞', '混沌新星', '恶魔变形', '复仇回避'], weak: ['横扫', '献祭光环', '邪能冲撞'] },
        { key: 'vengeance', name: '复仇', role: 'tank', icon: 'ability_demonhunter_spectank', strong: ['裂魂', '灵魂裂劈', '幽魂炸弹', '恶魔尖刺', '地狱火撞击', '烈火烙印', '灵魂劈砍'], weak: ['恶魔变形', '邪能毁灭'] }
      ],
      '唤魔师': [
        { key: 'devastation', name: '湮灭', role: 'dps', icon: 'classicon_evoker_devastation', strong: ['火焰吐息', '永恒之吐息', '裂解', '碧蓝打击', '狂龙之怒', '深呼吸'], weak: ['青铜龙的祝福', '灭杀'] },
        { key: 'preservation', name: '恩护', role: 'heal', icon: 'classicon_evoker_preservation', strong: ['翡翠之花', '回响', '梦境吐息', '翡翠精华', '回溯', '精神之花', '抚慰之光'], weak: ['火焰吐息'] },
        { key: 'augmentation', name: '增辉', role: 'dps', icon: 'classicon_evoker_augmentation', strong: ['黑檀之力', '地壳激变', '炽火龙鳞', '预言', '亘古吐息', '龙人学识', '时空守卫'], weak: [] }
      ]
    };
    function inferSpec(wr) {
      if (!wr || !wr.className) return null;
      var defs = SPEC_DEFS[wr.className] || [];
      if (!defs.length) return null;
      // v0.10+: the backend infers the spec from the player's own ability kit.
      // Trust a confirmed backend spec (and never fall back to guessing when the
      // backend explicitly says the evidence is insufficient).
      if (wr.specKey) {
        var picked = null;
        defs.forEach(function (d) { if (d.key === wr.specKey) picked = d; });
        if (picked) return picked;
        return { key: wr.specKey, name: wr.specZh || wr.specKey, role: wr.specRole || 'dps', icon: '' };
      }
      if (wr.specConfidence === 'unknown') return null;
      var evText = (wr.evidence || []).join('|');
      var dps = wr.dps ? Number(wr.dps.value) : 0;
      var hps = wr.hps ? Number(wr.hps.value) : 0;
      var dtps = wr.dtps ? Number(wr.dtps.value) : 0;
      dps = isFinite(dps) ? dps : 0; hps = isFinite(hps) ? hps : 0; dtps = isFinite(dtps) ? dtps : 0;
      var roleHint = dps;
      if (hps > 0 && hps >= Math.max(20, dps * 1.2)) roleHint = 'heal';
      else if (dtps >= 80 && dtps >= dps * 0.5) roleHint = 'tank';
      var hasRole = defs.some(function (sp) { return sp.role === roleHint; });
      var best = defs[0], bestScore = -1;
      defs.forEach(function (sp) {
        var sc = 0;
        (sp.strong || []).forEach(function (w) { if (evText.indexOf(w) >= 0) sc += 4; });
        (sp.weak || []).forEach(function (w) { if (evText.indexOf(w) >= 0) sc += 1; });
        if (hasRole && sp.role === roleHint) sc += 6;
        if (sc > bestScore) { bestScore = sc; best = sp; }
      });
      return best;
    }
    function wclFindRow(wcl, r) {
      if (!wcl || !wcl.available || !Array.isArray(wcl.rows)) return null;
      var rn = r ? (r.name || (r.player && r.player.name)) : null;
      var i;
      for (i = 0; i < wcl.rows.length; i++) { var w = wcl.rows[i]; if (w.guid && r && r.guid && w.guid === r.guid) return w; }
      if (rn) for (i = 0; i < wcl.rows.length; i++) { if (wcl.rows[i].name === rn) return wcl.rows[i]; }
      return null;
    }
    function wclParseInfo(r, metricKey, wcl, busy, err, rangeActive) {
      var kind = metricKey === 'dtps' ? '承伤' : metricKey === 'hps' ? '治疗' : '输出';
      if (rangeActive) return { main: '—', sub: '仅整场', none: true, tip: '时间选区生效中：WCL 参考分只按整场 Boss 战映射，不会把选区数据用于对比；清除选区后自动恢复。' };
      if (!wcl) {
        if (busy) return { main: '…', sub: '读取中', none: true, tip: '正在读取 WCL 专精曲线公开参考数据；完成后本列自动填入。' };
        if (err) return { main: '—', sub: '暂不可用', none: true, tip: 'WCL 专精曲线数据读取失败：' + err };
        return { main: '—', sub: '待匹配', none: true, tip: '尚未读取本场的 WCL 专精曲线数据。' };
      }
      if (!wcl.available) {
        var pendingSub = wcl.reasonCode === 'quota' || wcl.reasonCode === 'budget' ? '等待额度'
          : wcl.reasonCode === 'fetching' ? '抓取中'
            : wcl.reasonCode === 'auth' ? '凭证失效'
              : wcl.reasonCode === 'no-key' ? '未配置凭证' : '暂无';
        var jobNote = wcl.job ? ('后台任务进度 ' + (wcl.job.done || 0) + '/' + (wcl.job.total || 0) + ' 项专精曲线') : '';
        return { main: '—', sub: pendingSub, none: true, tip: '本场 WCL 专精曲线数据当前不可用：' + (wcl.reason || '') + (jobNote ? '（' + jobNote + '）' : '') };
      }
      var wr = wclFindRow(wcl, r);
      if (!wr) return { main: '—', sub: '未匹配', none: true, tip: '本场玩家未在 WCL 公开参考样本中匹配到同职业记录。' };
      var legacy = wcl.scoreMethod === 'legacy-ranking-percentile';
      var curveMethod = wcl.scoreMethod === 'wcl-spec-curve';
      var m = wr[metricKey] || {};
      var metricLabel = metricKey === 'dps' ? '输出 DPS' : metricKey === 'hps' ? '治疗 HPS' : '承伤 DTPS';
      // v0.10 spec-curve cells that are intentionally not scored (tank / unknown spec / non-primary metric).
      if (curveMethod && metricKey === 'dtps') {
        return { main: '—', sub: '不评估', none: true, tip: '本次排名口径只评估输出/治疗的专精曲线参考分；整份日志共用同一套曲线，不再抓取、不评估承伤 DTPS。承伤数据可在承伤页查看本地战斗统计。' };
      }
      if (curveMethod && metricKey !== 'dtps' && m.notScored) {
        var reason = m.notScoredReason || '';
        var shortSub = reason === 'tank' ? '坦克不评' : reason === 'spec-unknown' ? '专精待确认' : reason === 'dps-spec-nonprimary' || reason === 'heal-spec-nonprimary' ? '非主指标' : reason === 'below-range' || reason === 'above-range' ? '超出范围' : reason === 'class-unknown' ? '职业未知' : '不评分';
        var why;
        if (reason === 'tank') why = '该玩家被本地技能构成推断为坦克专精' + (wr.specZh ? '（' + wr.specZh + '）' : '') + '，坦克不参与输出/治疗曲线评分；本次也不评估承伤 DTPS。';
        else if (reason === 'spec-unknown') why = '本地技能证据不足，无法确认专精' + (wr.specGuessZh ? '（倾向 ' + wr.specGuessZh + '，但证据不足，不评分）' : '') + '；输出/治疗列不给分，避免套用错误的专精曲线。';
        else if (reason === 'dps-spec-nonprimary') why = '该玩家被推断为输出专精' + (wr.specZh ? '（' + wr.specZh + '）' : '') + '，输出专精只评主指标 DPS，治疗 HPS 不评分。';
        else if (reason === 'heal-spec-nonprimary') why = '该玩家被推断为治疗专精' + (wr.specZh ? '（' + wr.specZh + '）' : '') + '，治疗专精只评主指标 HPS，输出 DPS 不评分。';
        else if (reason === 'class-unknown') why = '本地技能构成无法识别职业，不评分。';
        else why = m.note || '该指标不参与专精曲线评分。';
        return { main: '—', sub: shortSub, none: true, tip: (wr.className ? wr.className + ' · ' : '') + kind + '列：' + why + (m.value !== undefined && m.value !== null && isFinite(Number(m.value)) ? '（本地 ' + metricLabel + ' ' + wclRound1(m.value) + '，仅供参考）' : '') };
      }
      if (curveMethod && metricKey !== 'dtps' && m.curveMissing) {
        return { main: '—', sub: '曲线缺失', none: true, tip: (m.note || (kind + '曲线获取失败')) + (m.value !== undefined && m.value !== null && isFinite(Number(m.value)) ? '；本地 ' + metricLabel + ' ' + wclRound1(m.value) + '，本次不给分。' : '。') };
      }
      var p = metricKey === 'dtps' ? m.lowPercent : legacy ? m.percentile : m.score;
      var ok = p !== null && p !== undefined && isFinite(Number(p));
      if (!ok) {
        var noneTip = metricKey === 'dtps' ? (wr.className || '该职业') + ' 的' + kind + '暂无可用 DTPS 低分位参考。'
          : curveMethod ? (wr.className || '') + (wr.specZh ? '·' + wr.specZh : '') + ' 本地 ' + metricLabel + ' ' + wclRound1(m.value) + '，本次没有可用的专精曲线参考分（真实 parse 分数锚点不足或曲线缺失）。'
            : (wr.className || '该职业') + ' 的' + kind + '暂无可用 WCL 参考分位' + (legacy ? '' : '（真实分数缺失）') + '。';
        return { main: '—', sub: '暂无', none: true, tip: noneTip };
      }
      var v = Math.max(0, Math.min(100, Number(p)));
      var rv = wclRound1(v);
      var sampleN = metricKey === 'dtps' ? (m.sampleN || 0) : legacy ? (m.sampleN || 0) : (m.scoreSampleN || 0);
      var localVal = wclRound1(m.value);
      var main, sub, tip;
      if (metricKey === 'dtps') {
        main = '低 ' + Math.round(v) + '%';
        sub = legacy ? '旧榜低分位' : 'DTPS 低分位';
        tip = legacy ? '旧榜单同职业历史承伤排名低分位参考：DTPS 低于约 ' + rv + '%（越高表示承伤越低，N=' + sampleN + '）；不是 WCL 职业分数'
          : 'DTPS 低于约 ' + rv + '% 的同职业公开样本（越高表示承伤越低，N=' + sampleN + '）；来自公开报告伤害表抽样，不是 WCL 分数';
      } else if (legacy) {
        main = Math.round(v) + '%';
        sub = '旧榜分位';
        tip = (metricKey === 'dps' ? '输出 DPS' : '治疗 HPS') + ' 本地 ' + localVal + '，本机旧版 WCL 同职业公开榜历史参考分位约 ' + rv + '%（N=' + sampleN + '）；这是旧榜单排名参考，不是 WCL 职业分数。';
      } else if (curveMethod) {
        var cSign = m.edge === 'below' ? '≤' : m.edge === 'above' ? '≥' : '≈';
        var cb = m.curve || {};
        main = cSign + rv + '分';
        sub = '专精曲线';
        tip = (metricKey === 'dps' ? '输出 DPS' : '治疗 HPS') + ' 本地 ' + localVal + '，专精曲线参考 ' + cSign + ' ' + rv + ' 分（WCL Forever ' + ((wcl && wcl.region) || 'TW') + ' 区公开榜，样本 N=' + (cb.rows || m.sampleN || 0) + ' 行' + (cb.pages ? ' / ' + cb.pages + ' 页' : '') + '，真实 parse 分数锚点 N=' + (cb.anchors || m.scoreSampleN || 0) + '，锚点 rankPercent 为 WCL 全球口径；按本地数值在榜中的位置分段线性插值）；整份日志所有 Boss 场次共用同一套曲线；近似估算，不是 WCL 官方对本玩家的评分。';
        if (m.edge === 'below-est') tip += '本地数值低于最低有效真实锚点：按「最低锚点分 × 本地数值 ÷ 最低锚点数值」从 0 分到该锚点作正比例粗略估算（≈）。这是低分段近似参考，不是上限/下限，也不是官方保底分；低分段样本较少时误差可能更大。';
        else if (m.edge === 'below') tip += '本地数值低于已抓全的区服公开榜榜底，且榜底有真实锚点，只能给出不高于榜底锚点分的参考（≤）。';
        else if (m.edge === 'above') tip += '本地数值高于顶部锚点，且顶部有真实锚点，给出不低于顶部锚点分的参考（≥）。';
        if (m.edge === 'below-est' && Number(cb.estimateAnchorValue) > 0 && typeof cb.estimateAnchorScore === 'number') tip += '本次最低有效锚点：DPS/HPS ' + wclRound1(cb.estimateAnchorValue) + ' → 真实 parse 分 ' + wclRound1(cb.estimateAnchorScore) + '；本地 ' + localVal + ' 按比例估算为 ≈' + rv + ' 分。';
        if (cb.pagesCapped) tip += '榜单已取到最大页数上限仍有更多行（仅使用前 ' + (cb.rows || m.sampleN || 0) + ' 行）；低于最低有效锚点仍显示 ≈ 比例近似分，但不把截断榜尾当作真实锚点。';
      } else {
        var prefix = m.edge === 'below' ? '≤' : m.edge === 'above' ? '≥' : '≈';
        main = prefix + Math.round(v) + '%';
        sub = '职业分位';
        tip = (metricKey === 'dps' ? '输出 DPS' : '治疗 HPS') + ' 本地 ' + localVal + '，最接近 WCL 公开参考样本 ' + wclRound1(m.refValue) + '；该样本本场真实 WCL 分数 ' + rv + '（N=' + sampleN + '）；近似映射，不是 WCL 官方对本玩家的评分。';
        if (m.edge === 'below') tip += '本地数值低于公开样本下限，显示上限参考。';
        else if (m.edge === 'above') tip += '本地数值高于公开样本上限，显示下限参考。';
      }
      var pc = v >= 100 ? '#e0a83e' : v >= 99 ? '#e06b9d' : v >= 95 ? '#e07b39' : v >= 75 ? '#9a82e8' : v >= 50 ? '#4a9bd8' : v >= 25 ? '#43a977' : '#8b93a6';
      return { main: main, sub: sub, pc: pc, none: false, tip: tip };
    }
    function WclCard(props) {
      var d = props.data, busy = !!props.busy, error = props.error || '';
      var legacy = !!(d && d.scoreMethod === 'legacy-ranking-percentile');
      var curve = !!(d && d.scoreMethod === 'wcl-spec-curve') || !d;
      var head = h('div', { className: 'wl-cardHead wl-wclHead' },
        h('div', { className: 'wl-wclTitleWrap' },
          h('div', { className: 'wl-cardTitle' }, legacy ? 'WCL 历史参考分位' : curve ? 'WCL 专精曲线参考分' : 'WCL 职业分数'),
          h('span', { className: 'wl-wclBeta' }, 'BETA'),
          h('span', { className: 'wl-wclTag' + (legacy ? ' is-legacy' : '') }, legacy ? '旧缓存回退 · 非职业分数' : curve ? '整份日志共享 · 区服专精曲线' : '样本映射'),
          d && d.available && d.frozenAt ? h('span', { className: 'wl-wclTag is-frozen', title: '整份日志排名任务完成后一次性冻结保存；所有 Boss 场次共用这套曲线与结果，之后切换/重启不再更新，只有手动「重新匹配」才会重建' }, '已冻结 · 日志共享') : null,
          d && d.available ? h('span', { className: 'wl-wclRegion' }, 'Forever · ' + (d.region || 'TW') + ' 区' + (curve ? '（锚点全球百分位）' : '')) : null
        ),
        h('button', { type: 'button', className: 'wl-btn wl-wclRefresh', onClick: props.onRefresh, disabled: busy || !!props.rangeActive || !!(d && d.pending), title: curve ? '手动重建整份日志的 WCL 专精曲线参考结果：重新读取 WCL Forever ' + ((d && d.region) || 'TW') + ' 区公开榜，按整份日志统一推断的专精与各场次最低本地值自适应拉取曲线（默认最多 20 页，每专精最多回查 9 个真实 parse 分数锚点，支持 DSH_WCL_MAX_PAGES / DSH_WCL_RANK_ANCHORS 调整；列表抓完即停）；锚点之间分段线性插值（≈）；低于最低有效锚点时按「0→该锚点」数值比例估算 ≈ 低段近似分（不是上下限、不是官方保底分）；高于顶部且顶部有真实锚点才给 ≥ 参考；覆盖整份日志的冻结结果；仍新鲜（24 小时内且覆盖本次最低值）的共享曲线会直接复用；不再抓取承伤 DTPS。平时读取/重启不会自动更新。只发送公开查询，不含本地日志、玩家名或本地数值' : '手动重新匹配整份日志：重新读取 WCL Forever 公开榜、样本的实际 parse 分数与公开报告，并覆盖已冻结结果；平时读取/重启不会自动更新。只发送公开查询，不含本地日志、玩家名或本地数值' }, h(RefreshIcon), busy ? '读取中…' : (d && d.pending) ? '后台抓取中' : legacy ? '重新匹配' : '刷新参考数据')
      );
      if (props.rangeActive) {
        return h('div', { className: 'wl-card wl-wclCard' }, head,
          h('div', { className: 'wl-wclNotice' }, h('span', { className: 'wl-wclNoticeDot' }), curve ? '时间选区生效中：下表「WCL 曲线分」只按整场 Boss 战映射，不会把选区数据用于对比；清除选区后会自动恢复。' : '时间选区生效中：下表「排名%」只按整场 Boss 战映射，不会把选区数据用于对比；清除选区后会自动恢复。')
        );
      }
      if (error) {
        return h('div', { className: 'wl-card wl-wclCard' }, head,
          h('div', { className: 'wl-err wl-wclErr' }, 'WCL 公开参考数据读取失败：' + error + ' ', h('button', { type: 'button', className: 'wl-btn', onClick: props.onRefresh }, '重试'))
        );
      }
      if (!d) {
        return h('div', { className: 'wl-card wl-wclCard' }, head,
          h('div', { className: 'wl-wclLoading' }, h('div', { className: 'wl-spinner' }),
            h('div', null,
              h('div', { className: 'wl-wclLoadingTitle' }, '正在读取整份日志的 WCL Forever 专精曲线排名…'),
              h('div', { className: 'wl-wclLoadingSub' }, '日志首次读取后会自动在后台为整份日志的每场 Boss 战建立排名任务，按专精共享曲线（以最后一场成功击杀统一个人职业/专精档案，支持本地人工校正），只抓取输出/治疗主指标的区服专精榜（每页 100 行、自适应最多 20 页、默认最多 9 个真实 parse 分数锚点，列表抓完即停）并受 WCL 点数预算保护：预算不足会自动暂停，到额度重置时间自动续跑；全部专精完成后一次性冻结，所有 Boss 场次的页面同时显示统一格式的参考分。锚点之间分段线性插值（≈）；低于最低有效锚点时按「0→该锚点」数值比例估算 ≈ 低段近似分（不是上下限或官方保底分）；高于顶部且顶部有真实锚点时显示 ≥；只有缺少可用基数等无法定位的情况才不给分。之后切换指标/场次或重启都不再更新，只有手动「重新匹配」才重建整份日志结果。下表首列会显示专精曲线参考分、或者明确的“不评分/等待额度/专精待确认”原因；本地日志、玩家名和数值不会离开这台电脑。')
            )
          )
        );
      }
      if (d.pending) {
        var job = d.job || {};
        var total = job.total || 0, done = job.done || 0;
        var pctDone = total ? Math.round(done * 100 / total) : 0;
        var nextText = job.nextRunAt ? new Date(job.nextRunAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : '';
        var waitTitle = job.waitReason === 'quota' ? 'WCL 数据库点数配额暂时不足，已暂停等待额度重置'
          : job.waitReason === 'budget' ? 'WCL 点数预算不足，为节省额度已暂停等待额度重置'
            : job.waitReason === 'network' ? '网络波动，稍后自动重试'
              : job.status === 'running' ? '正在后台抓取专精曲线' : '等待继续抓取专精曲线';
        return h('div', { className: 'wl-card wl-wclCard' }, head,
          h('div', { className: 'wl-wclFrozen' },
            h('span', { className: 'wl-wclFreezeDot' }),
            h('span', null, waitTitle + '：已完成 ' + done + '/' + total + ' 项专精曲线（' + pctDone + '%）' + (nextText ? '，预计 ' + nextText + ' 自动续跑' : '') + '。整份日志的所有 Boss 场次共用同一套曲线，全部专精完成后会一次性同步显示；页面每几秒自动刷新进度，无需停留或手动操作。')
          ),
          h('div', { className: 'wl-wclLoading', style: { paddingTop: '2px', paddingBottom: '4px' } },
            h('div', { className: 'wl-wclLoadingSub' }, d.reason || '正在后台读取 WCL 专精曲线公开参考数据…')
          )
        );
      }
      if (!d.available) {
        var isV2 = d.apiVersion === 'v2';
        var missingCredTitle = isV2 ? '尚未配置 WCL V2 凭证' : '尚未配置 WCL 公共 API Key';
        var missingCredPath = isV2 ? (d.credentialsPath || d.configPath) : d.configPath;
        var missingCredHint = isV2
          ? '（在 wcl-api.json 中填 clientId 字段与 clientSecret 字段；只保存在本机，不会写入日志或上传）。'
          : '（JSON 中填 apiKey 字段；只保存在本机，不会写入日志或上传）。';
        return h('div', { className: 'wl-card wl-wclCard' }, head,
          h('div', { className: 'wl-wclUnavailable' },
            h('div', { className: 'wl-wclUNTitle' }, d.reasonCode === 'no-key' ? missingCredTitle : d.reasonCode === 'quota' || d.reasonCode === 'budget' ? 'WCL 查询点数暂时不足' : d.reasonCode === 'auth' ? 'WCL V2 凭证无效或已失效' : d.reasonCode === 'unavailable' && d.logFrozen ? 'WCL 整份日志排名任务失败' : curve ? '当前无法读取 WCL 专精曲线参考分' : '当前无法映射 WCL 职业分数'),
            h('div', { className: 'wl-wclUNMsg' }, d.reason || '暂不可用'),
            missingCredPath && d.reasonCode === 'no-key' ? h('div', { className: 'wl-wclUNHint' }, '配置位置：', h('code', null, missingCredPath), missingCredHint) : null
          )
        );
      }
      var updated = d.fetchedAt ? new Date(d.fetchedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : '—';
      var legacyAt = (d.legacyCacheFetchedAt || d.fetchedAt) ? new Date(d.legacyCacheFetchedAt || d.fetchedAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '未知时间';
      var frozenAt = d.frozenAt ? new Date(d.frozenAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';
      var warnList = (d.warnings || []).slice();
      if (legacy) warnList = warnList.filter(function (w) { return String(w).indexOf('WCL 公开数据读取失败') !== 0; });
      var fallbackNotice = legacy ? h('div', { className: 'wl-wclFallback' },
        h('span', { className: 'wl-wclNoticeDot' }),
        h('div', null,
          h('b', null, 'WCL 当前不可用，本场先用旧榜单缓存回退。'),
          '下表「排名%」显示的“约 X%”是同职业历史排名参考分位，',
          h('b', null, '不是 WCL 职业分数'),
          '（' + (d.legacyReason || '公开数据读取失败') + '）。本机旧缓存抓取于 ' + legacyAt + '；等 WCL 恢复后点右上角「重新匹配」才会更新为真实分数。'
        )
      ) : null;
      var frozenNotice = d.frozenAt ? h('div', { className: 'wl-wclFrozen' },
        h('span', { className: 'wl-wclFreezeDot' }),
        h('span', null, (curve ? '整份日志排名任务已完成并冻结于 ' : '匹配并已冻结于 ') + frozenAt + (curve ? '：所有 Boss 场次共用这套专精曲线与结果（输出/治疗参考分口径）' : '') + '；后续切换、重新打开或重启不再更新，只有手动点「' + (legacy ? '重新匹配' : '刷新参考数据') + '」才会' + (curve ? '重建整份日志结果。' : '重新匹配。'))
      ) : null;
      var refreshFailNotice = d.refreshFailed ? h('div', { className: 'wl-wclRefreshFail' }, '手动刷新失败，继续使用已冻结的整份日志排名结果：' + (d.refreshError || 'WCL 暂时不可用')) : null;
      return h('div', { className: 'wl-card wl-wclCard' },
        head,
        fallbackNotice,
        frozenNotice,
        refreshFailNotice,
        h('div', { className: 'wl-wclSubline' }, legacy
          ? '下表首列「排名%」 = 本机旧版 WCL 公开榜历史参考分位（旧榜回退，非 WCL 职业分数）· 绝不上传本地日志、玩家名或数值；WCL 恢复后手动重新匹配才替换为真实分数'
          : curve
            ? '下表首列「WCL 曲线分」 = 整份日志所有 Boss 战共用同一套区服（' + (d.region || 'TW') + ' 区）专精曲线：按统一档案（以最后一场成功击杀为准，支持本地人工校正）确认职业与专精，把各场次本地 DPS/HPS 的最低值作为目标自适应抓取该区专精榜（每页 100 行、最多 20 页，列表抓完即停；最多回查 9 个真实 WCL parse 分数锚点，锚点为 WCL 全球百分位）估算参考分：锚点之间分段线性插值（≈）；低于最低有效锚点时按「0→该锚点」数值比例估算 ≈ 低段近似分（不是上下限或官方保底分）；高于顶部且顶部有真实锚点显示 ≥（近似估算，不是 WCL 官方对本玩家的评分）· 坦克/专精待确认不评输出治疗分 · 本次口径不抓取、不评估承伤 DTPS · 绝不上传本地日志、玩家名或数值'
            : '下表首列「排名%」 = WCL 职业分数（本地数值最接近的公开样本在其专精内的真实 parse 分数，近似映射）· 绝不上传本地日志、玩家名或数值 · 职业与天赋由本地技能构成推断'),
        h('div', { className: 'wl-wclFoot' },
          h('span', null, legacy
            ? '参考区：Forever · ' + (d.region || 'TW') + ' 区 · 旧榜单缓存抓取于 ' + legacyAt + ' · 来源：本机历史公开榜（非实时、非 WCL 职业分数）'
            : curve
              ? '参考区：Forever · ' + (d.region || 'TW') + ' 区公开榜（锚点 rankPercent 为 WCL 全球 parse 百分位口径）· 整份日志共享曲线 · 锚点更新于 ' + updated
              : '参考区：Forever · ' + (d.region || 'TW') + ' 区 · 样本更新于 ' + updated),
          h('span', null, legacy
            ? '口径：排名% = 旧榜同职业历史分位（输出/治疗越高越好；承伤为 DTPS 低分位，越高说明承伤越低）· 职业色与天赋图标由本地技能构成推断 · WCL 恢复后手动「重新匹配」才换真实分数。'
            : curve
              ? '口径：输出/治疗 = 仅本职主指标（输出专精 DPS / 治疗专精 HPS；坦克、专精待确认、混合双修不评分），取最多 9 个公开行的真实 parse 分数作锚点（≈/≥，越高越好；锚点不足 2 个不给分）；锚点之间按本地数值位置分段线性插值（≈）；低于最低有效真实锚点时按「0分→该锚点」的数值比例估算低段近似分（≈，不是上限/下限或官方保底分）；高于顶部且顶部有真实锚点时显示 ≥ 顶部锚点分参考；其余无法定位才不给分。承伤本次不评估。曲线 24 小时内且已覆盖最低本地值时跨场次复用。'
              : '口径：输出/治疗 = 参考样本真实 WCL 分数（≈/≤/≥，越高越好；近似映射，非官方对本玩家评分）；承伤 = 公开报告抽样的 DTPS 低分位参考（非 WCL 分数，越高说明承伤越低）。')
        ),
        warnList.length ? h('div', { className: 'wl-wclWarn' }, (legacy ? '缓存提示：' : '样本提示：') + warnList.slice(0, 4).join('；') + (warnList.length > 4 ? ' …' : '')) : null,
        busy ? h('div', { className: 'wl-wclUpdating' }, h('div', { className: 'wl-spinner' }), '正在后台重建整份日志的 WCL 参考结果；完成后所有 Boss 场次会同步显示，无需停留等待…') : null
      );
    }

    /* ------------------------- 全日志评分总览页 ------------------------- */
    function ovwTime(ms) {
      if (!ms) return '--';
      var d = new Date(ms);
      if (isNaN(d.getTime())) return String(ms);
      function p(n) { return n < 10 ? '0' + n : '' + n; }
      return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
    }
    function ovwScoreColor(v) {
      return v >= 100 ? '#e0a83e' : v >= 99 ? '#e06b9d' : v >= 95 ? '#e07b39' : v >= 75 ? '#9a82e8' : v >= 50 ? '#4a9bd8' : v >= 25 ? '#43a977' : '#8b93a6';
    }
    function ovwNoScoreLabel(c) {
      if (c.notScoredReason === 'below-range') return '缺少基数';
      if (c.notScoredReason === 'above-range') return '超范围';
      if (c.curveMissing) return '曲线缺失';
      if (c.notScoredReason === 'pending' || c.notScoredReason === 'waiting') return '待评分';
      return '未给分';
    }
    function ovwCellTip(c, fight, player, metricLabel, bestMode) {
      var head = (bestMode ? '本首领个人最佳，来自' : '') + '第 #' + String(fight.order).padStart(2, '0') + ' 场 · ' + fight.encounterName + ' · ' + (fight.success ? '击杀' : '失败') + ' · ' + clock(fight.durationSec);
      if (typeof c.score === 'number') {
        var mark = c.edge === 'above' ? '≥' : c.edge === 'below' ? '≤' : '≈';
        var edgeTxt = c.edge === 'above'
          ? '本地值高于最高采样锚点，显示顶部锚点下限参考（≥）'
          : c.edge === 'below'
            ? '本地值低于榜单底部真实锚点，显示榜底锚点上限参考（≤）'
            : c.edge === 'below-est'
              ? '本地值低于最低有效锚点，按「0分→该锚点」的数值比例估算低段近似分（≈；不是上下限或官方保底分）'
              : '在相邻真实锚点之间分段线性估算（≈）';
        var parts = [head, '专精曲线参考分 ' + mark + c.score.toFixed(1) + '：' + edgeTxt,
          '本地 ' + metricLabel + ' ' + fmt(c.value) + '；锚点 ' + c.scoreSampleN + ' 个 / 公开样本 ' + c.sampleN + ' 行；' + (player.specZh || player.specEn || player.specKey) + ' ' + metricLabel,
          '非 WCL 官方对本玩家的评分；整份日志按专精共享曲线估算'];
        if (c.note) parts.push(c.note);
        return parts.join('；');
      }
      var why = c.notScoredReason === 'below-range' ? '低于最低有效锚点但缺少可用的正数锚点基数，无法按比例估算'
        : c.notScoredReason === 'above-range' ? '高于已抓取公开锚点范围，后端不给分'
          : c.curveMissing ? '缺少该专精的可用参考曲线' : '已冻结结果中本场无可用的估算分';
      return head + '；' + why + '。' + (c.note ? '；' + c.note : '');
    }
    function ovwAvgTip(avg, bestMode, metricLabel) {
      if (!avg.n) return '暂无已评分场次，不计入均分，也不按 0 分处理。';
      var txt = (bestMode ? '按首领个人最佳：每个首领取所有在场尝试中最高的已评分数，再对 ' + avg.n + ' 个有分首领求算术平均（共 ' + avg.total + ' 个首领）' : '场均分：对 ' + avg.n + ' 个已评场次的估算分求算术平均（共 ' + avg.total + ' 场）') + '。';
      if (avg.bounded) txt += '其中 ' + avg.bounded + ' 个为 ≥ / ≤ 边界参考，按所显示的锚点值计入。';
      txt += '缺席和未给分的场次不参与平均，不补 0；这是 ' + metricLabel + ' 专精曲线参考分的平均，不是 WCL 官方综合分。';
      return txt;
    }
    function RankingOverview(props) {
      var d = props.data || null;
      var roleSt = useState(function () { var v = readStored('dsh-wowlog.overviewRole', 'all'); return (v === 'dps' || v === 'heal') ? v : 'all'; });
      var role = roleSt[0], setRole = roleSt[1];
      var modeSt = useState(function () { return readStored('dsh-wowlog.overviewMode', 'fights') === 'bosses' ? 'bosses' : 'fights'; });
      var mode = modeSt[0], setMode = modeSt[1];
      useEffect(function () { writeStored('dsh-wowlog.overviewRole', role); }, [role]);
      useEffect(function () { writeStored('dsh-wowlog.overviewMode', mode); }, [mode]);

      var available = !!(d && d.available);
      var fights = (available && Array.isArray(d.fights)) ? d.fights : [];
      var groups = (available && Array.isArray(d.groups)) ? d.groups : [];
      var roleCounts = { all: 0, dps: 0, heal: 0 };
      groups.forEach(function (g) { var n = g.players ? g.players.length : 0; roleCounts.all += n; if (g.role === 'dps' || g.role === 'heal') roleCounts[g.role] = n; });

      // 列：逐场 = 每次成功击杀一列；按首领最佳 = 同一 encounter 的多次成功击杀合并成一列。
      // 失败尝试由后端剔除，不占列、不计分，也不进入均分。
      var columns = [];
      if (mode === 'bosses') {
        var bossMap = {};
        fights.forEach(function (f, i) {
          var k = String(f.encounterId);
          if (!bossMap[k]) {
            bossMap[k] = { key: 'b' + k, encounterId: f.encounterId, name: f.encounterName, attempts: 0, kills: 0, indices: [] };
            columns.push(bossMap[k]);
          }
          bossMap[k].attempts++; bossMap[k].kills += f.success ? 1 : 0; bossMap[k].indices.push(i);
        });
        columns.forEach(function (c) {
          c.kicker = c.kills > 1 ? c.kills + ' 次成功击杀' : '成功击杀';
          c.status = '已计入';
          c.statusClass = 'is-kill';
          c.sub = '个人最佳';
          c.title = c.name + '：计入 ' + c.kills + ' 次成功击杀，失败尝试不计；每名玩家取本首领已计入击杀中最高的已评分数（边界分按所显示的锚点值参与比较）';
        });
      } else {
        columns = fights.map(function (f, fi) {
          return {
            key: 'f' + f.segId, fight: f, indices: [fi],
            kicker: '#' + String(f.order).padStart(2, '0'), status: '击杀', statusClass: 'is-kill',
            name: f.encounterName, sub: clock(f.durationSec),
            title: '成功击杀 #' + String(f.order).padStart(2, '0') + ' · ' + f.encounterName + ' · ' + clock(f.durationSec)
          };
        });
      }

      var viewGroups = [];
      if (available) {
        groups.forEach(function (g) {
          if (role !== 'all' && g.role !== role) return;
          var rows = (g.players || []).map(function (p) {
            var entries = columns.map(function (col) {
              var best = null, bestFight = null;
              col.indices.forEach(function (fi) {
                var c = p.cells ? p.cells[fi] : null;
                if (!c) return;
                var f = fights[fi];
                if (!best) { best = c; bestFight = f; return; }
                var cs = typeof c.score === 'number', bs = typeof best.score === 'number';
                if (cs && !bs) { best = c; bestFight = f; return; }
                if (!cs) return;
                if (c.score > best.score) { best = c; bestFight = f; return; }
                if (c.score === best.score && c.edge !== 'above' && c.edge !== 'below' && (best.edge === 'above' || best.edge === 'below')) { best = c; bestFight = f; }
              });
              return best ? { cell: best, fight: bestFight } : null;
            });
            var scoredEntries = entries.filter(function (e) { return e && typeof e.cell.score === 'number'; });
            var sum = scoredEntries.reduce(function (acc, e) { return acc + e.cell.score; }, 0);
            var bounded = scoredEntries.filter(function (e) { return e.cell.edge === 'above' || e.cell.edge === 'below'; }).length;
            return { player: p, entries: entries, avg: { score: scoredEntries.length ? Math.round((sum / scoredEntries.length) * 10) / 10 : null, n: scoredEntries.length, total: columns.length, bounded: bounded } };
          });
          rows.sort(function (a, b) {
            var av = a.avg.score === null ? -Infinity : a.avg.score, bv = b.avg.score === null ? -Infinity : b.avg.score;
            if (av !== bv) return bv - av;
            return String(a.player.name || '').localeCompare(String(b.player.name || ''), 'zh-CN');
          });
          var stats = { players: rows.length, present: 0, scored: 0, approximate: 0, above: 0, below: 0, notScored: 0, missing: 0, bounded: 0, sum: 0 };
          rows.forEach(function (r) {
            r.entries.forEach(function (e) {
              if (!e) { stats.missing++; return; }
              stats.present++;
              if (typeof e.cell.score === 'number') {
                stats.scored++; stats.sum += e.cell.score;
                if (e.cell.edge === 'above') { stats.above++; stats.bounded++; }
                else if (e.cell.edge === 'below') { stats.below++; stats.bounded++; }
                else stats.approximate++;
              } else stats.notScored++;
            });
          });
          stats.avgScore = stats.scored ? Math.round((stats.sum / stats.scored) * 10) / 10 : null;
          viewGroups.push({ role: g.role, label: g.label, metricLabel: g.metricLabel, rows: rows, stats: stats });
        });
      }

      var accentFor = function (r) { return r === 'dps' ? '#d0754a' : r === 'heal' ? '#3f9e7a' : '#7d8fd8'; };
      var hero = h('section', { className: 'wl-ovwHero' },
        h('div', { className: 'wl-ovwHeroTop' },
          h('div', { className: 'wl-ovwHeroMain' },
            h('div', { className: 'wl-ovwEyebrow' }, 'WARCRAFT LOGS STYLE · LOG-WIDE RANKINGS'),
            h('h2', { className: 'wl-ovwTitle' }, '全日志评分总览', h('span', { className: 'wl-ovwBeta' }, '本地估算')),
            h('p', { className: 'wl-ovwDesc' }, '只汇总成功击杀的首领战：把每个已击杀 Boss 摊开在同一张矩阵里，输出专精看 DPS 曲线参考分，治疗专精看 HPS 曲线参考分；失败战斗不计入场次、矩阵和均分。坦克不列分、缺席留白，哪一场稳、哪一场掉队一眼看清。'),
            available ? h('div', { className: 'wl-ovwMeta' },
              h('span', { className: 'wl-ovwChip is-live' }, h('span', { className: 'wl-ovwChipDot' }), '已冻结 · ' + ovwTime(d.finalizedAt)),
              h('span', { className: 'wl-ovwChip' }, '参考区 ', h('b', null, d.region || 'TW'), ' 公开榜'),
              h('span', { className: 'wl-ovwChip' }, '锚点 ', h('b', null, 'rankPercent'), ' · 全球口径'),
              h('span', { className: 'wl-ovwChip' }, '成功击杀 ', h('b', null, d.summary.fights), ' 场 · ', h('b', null, d.summary.uniqueBosses), ' 个首领'),
              d.summary.failedExcluded ? h('span', { className: 'wl-ovwChip', title: '失败战斗不计入场次、评分矩阵与均分' }, '失败 ', h('b', null, d.summary.failedExcluded), ' 场不计入') : null,
              props.fileName ? h('span', { className: 'wl-ovwChip', title: props.fileName }, '日志 ', h('b', null, props.fileName)) : null
            ) : null
          ),
          h('div', { className: 'wl-ovwHeroActions' },
            h('button', { type: 'button', className: 'wl-btn wl-ovwRefresh' + (props.busy ? ' is-spin' : ''), onClick: props.onRefresh, disabled: !!props.busy, title: '重新读取本地冻结结果；不会重置评分，也不会额外消耗 WCL 点数' }, h(RefreshIcon), props.busy ? '读取中…' : '刷新总览')
          )
        )
      );

      if (!d) {
        if (props.error) {
          return h('div', { className: 'wl-ovw' }, hero,
            h('div', { className: 'wl-card' }, h('div', { className: 'wl-ovwState' },
              h('div', { className: 'wl-ovwStateIcon' }, h(LogoIcon)),
              h('div', { className: 'wl-ovwStateBody' },
                h('div', { className: 'wl-ovwStateTitle' }, '总览读取失败'),
                h('div', { className: 'wl-ovwStateMsg' }, String(props.error)),
                h('div', { className: 'wl-ovwStateActions' }, h('button', { type: 'button', className: 'wl-btn', onClick: props.onRefresh }, h(RefreshIcon), '重试'))
              )
            ))
          );
        }
        return h('div', { className: 'wl-ovw' }, hero,
          h('div', { className: 'wl-card' }, h('div', { className: 'wl-ovwState' },
            h('div', { className: 'wl-spinner' }),
            h('div', { className: 'wl-ovwStateBody' },
              h('div', { className: 'wl-ovwStateTitle' }, '正在读取整份日志的评分总览…'),
              h('div', { className: 'wl-ovwStateMsg' }, '只读取本机冻结结果，不会重新请求 WCL。')
            )
          ))
        );
      }

      if (d.pending) {
        var job = d.job || {};
        var total = Math.max(0, num(job.total)), done = Math.max(0, Math.min(total, num(job.done)));
        var prog = total ? Math.round(done / total * 100) : 0;
        var isWait = d.reasonCode === 'quota' || d.reasonCode === 'budget';
        var waitHint = isWait && job.nextRunAt ? '预计恢复时间：' + ovwTime(job.nextRunAt) + '（额度重置后后台会自动继续抓取）。' : '';
        return h('div', { className: 'wl-ovw' }, hero,
          h('div', { className: 'wl-card' }, h('div', { className: 'wl-ovwState' },
            h('div', { className: 'wl-spinner' }),
            h('div', { className: 'wl-ovwStateBody' },
              h('div', { className: 'wl-ovwStateTitle' }, isWait ? '参考曲线还在后台补齐' : '整份日志的评分正在准备中'),
              h('div', { className: 'wl-ovwStateMsg' }, d.reason || 'WCL 专精曲线正在后台抓取，完成后所有场次会一次性出现在总览里。'),
              total ? h('div', { className: 'wl-ovwProgWrap' },
                h('div', { className: 'wl-ovwProg', role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': total, 'aria-valuenow': done, 'aria-label': '专精曲线抓取进度' }, h('div', { className: 'wl-ovwProgFill', style: { width: prog + '%' } })),
                h('span', { className: 'wl-ovwProgTxt' }, done + ' / ' + total + ' 项 · ' + prog + '%')
              ) : null,
              h('div', { className: 'wl-ovwStateHint' }, waitHint + '本页会自动刷新进度；也可以先切到「单场详情」查看已完成的首领战，完成后这里会自动出现整份矩阵。'),
              h('div', { className: 'wl-ovwStateActions' },
                h('button', { type: 'button', className: 'wl-btn', onClick: props.onRefresh, disabled: !!props.busy }, h(RefreshIcon), '立即刷新状态')
              )
            )
          ))
        );
      }

      if (!available) {
        return h('div', { className: 'wl-ovw' }, hero,
          h('div', { className: 'wl-card' }, h('div', { className: 'wl-ovwState' },
            h('div', { className: 'wl-ovwStateIcon' }, h(LogoIcon)),
            h('div', { className: 'wl-ovwStateBody' },
              h('div', { className: 'wl-ovwStateTitle' }, d.reasonCode === 'no-key' ? '尚未配置 WCL V2 凭证' : d.reasonCode === 'no-kills' ? '当前日志还没有可汇总的击杀' : '暂时无法显示全日志评分总览'),
              h('div', { className: 'wl-ovwStateMsg' }, d.reason || '当前日志还没有可用的整份冻结评分。'),
              h('div', { className: 'wl-ovwStateHint' }, d.reasonCode === 'no-key'
                ? '请检查本机 wcl-api.json 的 clientId / clientSecret 是否已正确保存后刷新；总览不会读取或上传本地日志内容。'
                : d.reasonCode === 'no-kills'
                ? '失败战斗不计入评分总览；有成功击杀的首领后重新打开或刷新本页即可。'
                : '可以到「单场详情」查看或重新匹配当前首领战；若凭证或点数问题已解决，回到这里刷新即可。'),
              h('div', { className: 'wl-ovwStateActions' },
                h('button', { type: 'button', className: 'wl-btn', onClick: props.onRefresh }, h(RefreshIcon), '重试')
              )
            )
          ))
        );
      }

      var sm = d.summary || {};
      var gDps = groups.filter(function (g) { return g.role === 'dps'; })[0];
      var gHeal = groups.filter(function (g) { return g.role === 'heal'; })[0];
      var statCards = [
        { accent: '#c9a24b', label: '击杀场次', value: String(sm.fights || 0), small: '场', sub: (sm.uniqueBosses || 0) + ' 个首领 · 仅计成功击杀', statTitle: ((sm.uniqueBosses || 0) + ' 个首领 · ' + (sm.kills || 0) + ' 次成功击杀') + (sm.failedExcluded ? ' · 另有 ' + sm.failedExcluded + ' 场失败不计入' : '') },
        { accent: '#d0754a', label: '输出 DPS', value: String(gDps ? gDps.stats.players : 0), small: '人', sub: gDps && gDps.stats.avgScore !== null ? '均分 ≈ ' + gDps.stats.avgScore.toFixed(1) + ' · 已评 ' + gDps.stats.scored + '/' + gDps.stats.present + ' 格' : '暂无已评分场次' },
        { accent: '#3f9e7a', label: '治疗 HPS', value: String(gHeal ? gHeal.stats.players : 0), small: '人', sub: gHeal && gHeal.stats.avgScore !== null ? '均分 ≈ ' + gHeal.stats.avgScore.toFixed(1) + ' · 已评 ' + gHeal.stats.scored + '/' + gHeal.stats.present + ' 格' : '暂无已评分场次' },
        { accent: '#7d8fd8', label: '评分覆盖', value: String(sm.scoredCells || 0), small: '/ ' + (sm.presentCells || 0) + ' 格', sub: '≈ ' + Math.max(0, (sm.scoredCells || 0) - (sm.aboveCells || 0) - (sm.belowCells || 0)) + ' · ≥ ' + (sm.aboveCells || 0) + ' · ≤ ' + (sm.belowCells || 0) + ' · 未给分 ' + (sm.notScoredCells || 0) }
      ];
      var statsRow = h('div', { className: 'wl-ovwStats' }, statCards.map(function (c) {
        return h('div', { key: c.label, className: 'wl-ovwStat', style: { '--ovw-accent': c.accent } },
          h('div', { className: 'wl-ovwStatL' }, h('span', { className: 'wl-ovwStatDot' }), c.label),
          h('div', { className: 'wl-ovwStatV' }, c.value, h('small', null, c.small)),
          h('div', { className: 'wl-ovwStatS', title: c.statTitle || c.sub }, c.sub)
        );
      }));

      var filters = [
        { key: 'all', label: '全部', n: roleCounts.all, dot: '' },
        { key: 'dps', label: '输出 DPS', n: roleCounts.dps, dot: '#d0754a' },
        { key: 'heal', label: '治疗 HPS', n: roleCounts.heal, dot: '#3f9e7a' }
      ];
      var toolbar = h('div', { className: 'wl-ovwToolbar' },
        h('div', { className: 'wl-ovwFilter', role: 'group', 'aria-label': '按职责筛选评分矩阵' },
          h('span', { className: 'wl-ovwToolLabel' }, '职责'),
          filters.map(function (f) {
            return h('button', { key: f.key, type: 'button', className: 'wl-ovwSeg' + (role === f.key ? ' is-on' : ''), onClick: function () { setRole(f.key); }, 'aria-pressed': role === f.key,
              title: f.key === 'dps' ? '只显示输出专精的 DPS 曲线参考分' : f.key === 'heal' ? '只显示治疗专精的 HPS 曲线参考分' : '同时显示输出 DPS 与治疗 HPS，坦克始终不列分' },
              f.dot ? h('span', { className: 'wl-ovwSegDot', style: { background: f.dot } }) : null,
              f.label, h('span', { className: 'wl-ovwSegN' }, String(f.n))
            );
          })
        ),
        h('div', { className: 'wl-ovwPillGroup', role: 'group', 'aria-label': '评分列展示方式' },
          h('button', { type: 'button', className: 'wl-ovwSeg' + (mode === 'fights' ? ' is-on' : ''), onClick: function () { setMode('fights'); }, 'aria-pressed': mode === 'fights', title: '每次成功击杀各占一列，查看击杀场表现与稳定性；失败不计入' },
            '逐场明细', h('span', { className: 'wl-ovwSegN' }, String(fights.length))
          ),
          h('button', { type: 'button', className: 'wl-ovwSeg' + (mode === 'bosses' ? ' is-on' : ''), onClick: function () { setMode('bosses'); }, 'aria-pressed': mode === 'bosses', title: '同一首领的多次成功击杀合并为一列，每名玩家取个人最高已评分后按首领求均分；失败不计入' },
            '按首领最佳', h('span', { className: 'wl-ovwSegN' }, String(columns.length))
          )
        )
      );

      var boards = [];
      if (!viewGroups.length) {
        boards.push(h('div', { className: 'wl-card' }, h('div', { className: 'wl-ovwEmpty' }, '这个职责下没有可显示的玩家。')));
      } else {
        viewGroups.forEach(function (g) {
          var accent = accentFor(g.role);
          var head = h('div', { className: 'wl-ovwGroupHead' },
            h('div', { className: 'wl-ovwGroupTitle', style: { '--ovw-accent': accent } },
              h('span', { className: 'wl-ovwRoleBar' }),
              h('span', { className: 'wl-ovwGroupName' }, g.label),
              h('span', { className: 'wl-ovwMetricTag' }, g.metricLabel + ' 分数'),
              h('span', { className: 'wl-ovwGroupCount' }, g.stats.players + ' 名玩家')
            ),
            h('div', { className: 'wl-ovwGroupMeta' },
              h('span', null, '已评 ', h('b', null, g.stats.scored + ' / ' + g.stats.present), ' 格'),
              g.stats.avgScore !== null ? h('span', null, '均分 ', h('b', null, '≈ ' + g.stats.avgScore.toFixed(1))) : null,
              g.stats.bounded ? h('span', null, '边界参考 ', h('b', null, String(g.stats.bounded)), ' 格') : null,
              g.stats.notScored ? h('span', null, '未给分 ', h('b', null, String(g.stats.notScored)), ' 格') : null
            )
          );
          var colHeads = columns.map(function (col) {
            return h('th', { key: col.key, scope: 'col', className: 'wl-ovwCol', title: col.title },
              h('div', { className: 'wl-ovwColHead' },
                h('div', { className: 'wl-ovwColTop' },
                  h('span', { className: 'wl-ovwColNo' }, col.kicker),
                  h('span', { className: 'wl-ovwRes ' + col.statusClass }, col.status)
                ),
                h('span', { className: 'wl-ovwBossName' }, col.name),
                h('span', { className: 'wl-ovwColSub' }, col.sub)
              )
            );
          });
          var bodyRows = g.rows.map(function (row, ri) {
            var p = row.player;
            var specTxt = p.specZh || p.specEn || p.specKey || '专精未知';
            var cls = p.className || p.classEn || '';
            var cd = classColorFor(cls, '#8b93a6');
            var cells = row.entries.map(function (entry, ci) {
              var col = columns[ci];
              if (!entry) return h('td', { key: col.key, title: col.name + ' · ' + p.name + ' 本场未参战（该职责无记录），缺席不记 0 分' }, h('span', { className: 'wl-ovwAbsent' }, '—'));
              var c = entry.cell, f = entry.fight;
              var tip = ovwCellTip(c, f, p, g.metricLabel, mode === 'bosses');
              if (typeof c.score === 'number') {
                var mark = c.edge === 'above' ? '≥' : c.edge === 'below' ? '≤' : '≈';
                return h('td', { key: col.key, title: tip },
                  h('span', { className: 'wl-ovwCellS' + ((c.edge === 'above' || c.edge === 'below') ? ' is-bounded' : ''), style: { '--pc': ovwScoreColor(c.score) }, 'aria-label': tip }, mark + c.score.toFixed(1))
                );
              }
              return h('td', { key: col.key, title: tip }, h('span', { className: 'wl-ovwNoCell' }, ovwNoScoreLabel(c)));
            });
            return h('tr', { key: p.guid || p.name, className: 'wl-ovwRow' },
              h('td', { className: 'wl-ovwPlayerCol' },
                h('div', { className: 'wl-ovwPlayer' },
                  h('span', { className: 'wl-ovwRank' + (ri < 3 ? ' is-top' : '') }, String(ri + 1).padStart(2, '0')),
                  h('span', { className: 'wl-ovwClassDot', style: { '--cd': cd } }),
                  h('div', { className: 'wl-ovwPlayerTxt' },
                    h('div', { className: 'wl-ovwPlayerName', title: p.name + ' · ' + cls + ' · ' + specTxt }, p.name),
                    h('div', { className: 'wl-ovwPlayerSpec', title: cls + ' · ' + specTxt + ' · ' + g.metricLabel },
                      h('span', null, specTxt),
                      cls ? h('span', null, '· ' + cls) : null,
                      p.specOverride ? h('span', { className: 'wl-ovwOverride', title: '该专精来自本机人工校正（仅本地生效）' }, '人工校正') : null
                    )
                  )
                )
              ),
              cells,
              h('td', { className: 'wl-ovwAvgTd', title: ovwAvgTip(row.avg, mode === 'bosses', g.metricLabel) },
                h('span', { className: 'wl-ovwAvgVal', style: { '--avc': row.avg.score !== null ? ovwScoreColor(row.avg.score) : undefined } }, row.avg.score !== null ? '≈ ' + row.avg.score.toFixed(1) : '—'),
                h('span', { className: 'wl-ovwAvgN' }, row.avg.n ? row.avg.n + ' / ' + row.avg.total + (mode === 'bosses' ? ' 首领' : ' 场') : '暂无评分')
              )
            );
          });
          var table = h('div', { className: 'wl-ovwScroll' },
      h('table', { className: 'wl-ovwTable', style: { minWidth: (158 + columns.length * 96 + 92) + 'px' }, 'aria-label': g.label + ' ' + g.metricLabel + ' 分数全日志总览：' + modeLabel(mode) },
              h('thead', null, h('tr', null,
                h('th', { className: 'wl-ovwCorner', scope: 'col' }, h('span', null, '玩家 / 专精'), h('small', null, g.rows.length + ' 人 · 按均分降序')),
                colHeads,
                h('th', { className: 'wl-ovwAvgTh', scope: 'col', title: mode === 'bosses' ? '各首领个人最佳的算术平均；未给分和缺席的首领不参与。' : '各已评场次估算分的算术平均；未给分和缺席不参与，边界按显示值计入。' },
                  h('b', null, '均分'), h('small', null, mode === 'bosses' ? '首领最佳均值' : '已评场次均值')
                )
              )),
              h('tbody', null, bodyRows)
            )
          );
    boards.push(h('section', { key: g.role, className: 'wl-card wl-ovwBoard wl-ovwGroup' }, head, h('div', { className: 'wl-ovwSwipe' }, '左右滑动查看各场评分 · 玩家列与均分固定'), table));
        });
      }
      function modeLabel(m) { return m === 'bosses' ? '成功击杀按首领取个人最佳后求均分' : '成功击杀逐场明细，均分取已评场次算术平均'; }

      return h('div', { className: 'wl-ovw' }, hero, statsRow,
        props.error ? h('div', { className: 'wl-warn' }, '总览刷新失败：' + props.error + '（当前显示的是上一次读取的本地结果）') : null,
        toolbar,
        boards,
        (d.warnings && d.warnings.length) ? h('div', { className: 'wl-warn' }, '参考曲线提示：' + d.warnings.join('；')) : null,
        h('div', { className: 'wl-ovwFoot' }, h('span', { className: 'wl-ovwFootMark' }),
          h('div', null,
            h('b', null, '读表：'), '≈ 为相邻真实锚点间的线性估算，或低于最低有效锚点时按「0分→该锚点」数值比例作出的低段近似估算（粗糙估算，不是上下限或官方保底分）；≥ / ≤ 为到达抓取边界后的保守参考，无法定位的边界 / 曲线缺失 / 待评分 不给分；', h('b', null, '—'), ' 表示本场未参战，不记 0 分。数字越高越好。'
          )
        ),
        h('div', { className: 'wl-ovwFoot' }, h('span', { className: 'wl-ovwFootMark' }),
          h('div', null,
            h('b', null, '均分：'), '仅汇总成功击杀，失败战斗不参与。逐场模式对已评场次求算术平均；按首领最佳模式先在每个首领下取个人最高已评分数，再对有分首领求平均。边界参考按显示值计入，缺席和未给分不参与，不补 0；这是本地专精曲线估算的均值，', h('b', null, '不是 WCL 官方综合分'), '。'
          )
        ),
        h('div', { className: 'wl-ovwFoot' }, h('span', { className: 'wl-ovwFootMark' }),
          h('div', null,
            h('b', null, '范围：'), '仅汇总成功击杀的首领战，失败战斗不占列、不计分、不参与均分；仅输出专精的 DPS 与治疗专精的 HPS；', h('b', null, '坦克已隐藏、不展示其分数'), (sm.tanksHidden ? '（本次计入的击杀中 ' + sm.tanksHidden + ' 名）' : ''), '，专精待确认 ' + (sm.unknownHidden || 0) + ' 人。参考区：Forever · ' + (d.region || 'TW') + ' 区公开榜（锚点 rankPercent 为 WCL 全球 parse 百分位口径）；整份日志共享曲线，冻结于 ' + ovwTime(d.finalizedAt) + '。'
          )
        ),
        h('div', { className: 'wl-ovwFoot' }, h('span', { className: 'wl-ovwFootMark' }),
          h('div', null,
            h('b', null, '只读本地：'), '打开本页只读取已冻结的整份日志结果，不重新请求 WCL、不强制重算、不消耗点数；也绝不上传本地日志、玩家名或数值。'
          )
        )
      );
    }

    function DeathRecapCard(props) {
      var s = props.summary || {};
      // 阵亡回放只展示真实阵亡。假死仍由后端识别并保留给 wowlog_death / 事件工具，
      // 但不混进这个板块的计数、名单或回放索引。
      var realDeaths = s.deaths || [];
      var deaths = realDeaths.slice().sort(function (a, b) { return (num(a.t) - num(b.t)) || (num(a.id || 0) - num(b.id || 0)); });
      var segId = s.seg ? s.seg.id : '';
      var idxSt = useState(0); var idx = idxSt[0], setIdx = idxSt[1];
      var dataSt = useState(null); var data = dataSt[0], setData = dataSt[1];
      var errSt = useState(''); var err = errSt[0], setErr = errSt[1];
      var busySt = useState(false); var busy = busySt[0], setBusy = busySt[1];
      var stepSt = useState(0); var step = stepSt[0], setStep = stepSt[1];
      var playSt = useState(false); var playing = playSt[0], setPlaying = playSt[1];
      var retrySt = useState(0); var retry = retrySt[0], setRetry = retrySt[1];

      useEffect(function () { setIdx(0); setData(null); setErr(''); setPlaying(false); setStep(0); }, [props.file, segId]);
      useEffect(function () { if (deaths.length && idx >= deaths.length) { setIdx(0); } }, [deaths.length, idx]);
      useEffect(function () {
        if (!props.file || !deaths.length) { setData(null); setBusy(false); return; }
        var alive = true;
        setBusy(true); setErr(''); setPlaying(false); setData(null);
        apiFetch('/death', { file: props.file, seg: segId, index: idx, kind: 'death' }).then(function (d) {
          if (!alive) return;
          setData(d); setBusy(false);
          var len = ((d.recap && d.recap.timeline) || []).length;
          setStep(len);
        }).catch(function (e) { if (!alive) return; setBusy(false); setErr(errText(e)); });
        return function () { alive = false; };
      }, [props.file, segId, idx, deaths.length, props.tick, retry]);
      useEffect(function () {
        if (!data) return;
        var r0 = data.recap || {};
        var ids = [];
        ['taken', 'healing'].forEach(function (k) { ((r0[k] && r0[k].abilities) || []).forEach(function (a) { ids.push(a.spellId); }); });
        (r0.timeline || []).forEach(function (e) { if (e.spellId) ids.push(e.spellId); });
        wantSpellMeta(ids);
      }, [data]);

      var timeline = (data && data.recap && data.recap.timeline) || [];
      var len = timeline.length;
      useEffect(function () {
        if (!playing) return;
        var id = setInterval(function () {
          setStep(function (v) { return v >= len ? v : v + 1; });
        }, 620);
        return function () { clearInterval(id); };
      }, [playing, len]);
      useEffect(function () { if (playing && step >= len) setPlaying(false); }, [playing, step, len]);

      if (!deaths.length) {
        return h('div', { className: 'wl-card' },
          h('div', { className: 'wl-cardHead' }, h('div', { className: 'wl-cardTitle' }, '阵亡回放'), h('div', { className: 'wl-cardNote' }, '死亡前 15 秒 · 逐事件重播')),
          h('div', { className: 'wl-cardBody' }, h('div', { className: 'wl-empty' }, '这个战斗段里没有真实阵亡记录。'))
        );
      }

      var curDeath = deaths[idx] || deaths[0];
      var before = '死亡前';
      var r = (data && data.recap) || {};
      var kb = r.killingBlow;
      var tp = r.taken || { total: 0, hits: 0, abilities: [] };
      var hp = r.healing || { total: 0, hits: 0, abilities: [] };
      var done = timeline.slice(0, step);
      var dealt = 0, healed = 0, castsDoneCount = 0;
      done.forEach(function (e) { if (e.kind === 'damage') dealt += num(e.amount); else if (e.kind === 'heal') healed += num(e.amount); else castsDoneCount += 1; });
      var net = dealt - healed;
      var maxT = 0;
      timeline.forEach(function (e) { if (e.kind === 'damage') maxT = Math.max(maxT, num(e.amount)); });

      var order = 1;
      if (data && data.death) {
        var c = 0;
        for (var di = 0; di <= idx && di < deaths.length; di++) {
          if ((deaths[di].kind || 'death') === (data.death.kind || 'death') && (deaths[di].guid === data.death.guid || deaths[di].name === data.death.name)) c++;
        }
        order = c || 1;
      }

      function togglePlay() {
        if (!len) return;
        if (playing) { setPlaying(false); return; }
        if (step >= len) { setStep(0); setPlaying(true); return; }
        setPlaying(true);
      }
      function evText(e) {
        if (e.kind === 'damage') return [h('b', null, e.srcName || '未知来源'), ' 的「', e.spell, '」→ ', h('b', null, curDeath.name)];
        if (e.kind === 'heal') return [h('b', null, e.srcName || '未知来源'), ' 的「', e.spell, '」→ ', h('b', null, curDeath.name), num(e.overheal) > 0 ? h('span', { className: 'wl-dim' }, '（过量 ' + exact(e.overheal) + '）') : null];
        return [h('b', null, curDeath.name), ' 施放「', e.spell, '」'];
      }
      function abilityCol(title, list, color) {
        var arr = list || [];
        var max = arr.reduce(function (m, a) { return Math.max(m, num(a.total)); }, 0) || 1;
        return h('div', null,
          h('div', { className: 'wl-drSub' }, h('span', null, title), h('span', null, arr.length + ' 项')),
          arr.length ? h('div', { className: 'wl-drAbList' }, arr.slice(0, 6).map(function (a, i) {
            var drStats = [['总量', exact(a.total)], ['命中', exact(a.hits) + ' 次'], ['最高', exact(a.max)], ['占比', pct(a.pct)]];
            return h('div', { key: (a.spellId || a.spell) + i, className: 'wl-drAb' },
              h('span', { className: 'wl-drAbName' }, h(SpellInline, { id: a.spellId, name: a.spell, stats: drStats, hint: '死亡前 ' + (r.windowSec || 15) + ' 秒窗口内' })),
              h('span', { className: 'wl-drAbVal' }, fmt(a.total) + ' · ' + a.hits + ' 次'),
              h('div', { className: 'wl-drAbTrack' }, h('div', { className: 'wl-drAbFill', style: { width: Math.max(2, pctOf(num(a.total), max)) + '%', background: color } }))
            );
          })) : h('div', { className: 'wl-empty', style: { padding: '4px 0' } }, '窗口内无记录')
        );
      }

      return h('div', { className: 'wl-card' },
        h('div', { className: 'wl-cardHead' },
          h('div', { className: 'wl-cardTitle' }, '阵亡回放',
            h('span', { className: 'wl-badge is-fail' }, realDeaths.length + ' 次阵亡')
          ),
          h('div', { className: 'wl-drHeadRight' }, h('div', { className: 'wl-cardNote' }, '死亡前 15 秒 · 承伤 / 受疗 / 施法'))
        ),
        h('div', { className: 'wl-cardBody' },
          h('div', { className: 'wl-drDeaths' }, deaths.map(function (x, i) {
            return h('button', { key: i, type: 'button', className: 'wl-drDeath' + (i === idx ? ' is-on' : ''), onClick: function () { setIdx(i); }, title: '查看 ' + x.name + ' 在 ' + (x.clock || '') + ' 的阵亡回放' },
              h('span', { className: 'wl-drDeathDot' }),
              h('span', null, x.name),
              h('span', { className: 'wl-drDeathT' }, '+' + clock(x.rel))
            );
          })),

          err ? h('div', { className: 'wl-err' }, '阵亡回放读取失败：' + err, h('button', { type: 'button', className: 'wl-btn', onClick: function () { setRetry(retry + 1); } }, '重试'))
            : busy && !data ? h('div', { className: 'wl-loading', style: { padding: '22px 10px' } }, h('div', { className: 'wl-spinner' }), '读取阵亡前 15 秒记录…')
            : !data ? h('div', { className: 'wl-empty' }, '选择上方一名玩家查看阵亡回放')
            : h('div', null,
              kb ? h('div', { className: 'wl-drKB' },
                h('span', { className: 'wl-drKBTag' }, '致命一击'),
                h('span', null, h('b', null, kb.srcName || '未知来源'), ' 的「', h('b', null, kb.spell || '未知技能'), '」', kb.crit ? '（暴击）' : ''),
                h('span', { className: 'wl-drKBSub' }, '死亡前 ' + Math.max(0, Math.round(num(kb.rel) * 10) / 10) + ' 秒 · 命中 ' + exact(kb.amount) + ' 点'),
                h('span', { className: 'wl-drKBAmount' }, '-' + exact(kb.amount))
              ) : h('div', { className: 'wl-drKB' },
                h('span', { className: 'wl-drKBTag' }, '无致命一击记录'),
                h('span', { className: 'wl-drKBSub' }, '死亡前 ' + (r.windowSec || 15) + ' 秒内没有这名玩家的直接承伤记录（可能是机制杀、环境伤害，或日志未覆盖）')
              ),
              h('div', { className: 'wl-drStats' },
                h('div', { className: 'wl-drStat', title: before + '窗口内实际承受的伤害' }, h('div', { className: 'wl-drStatL' }, before + '承伤'), h('div', { className: 'wl-drStatV', style: { color: 'var(--wl-red)' } }, fmt(tp.total)), h('div', { className: 'wl-drStatS' }, '命中 ' + tp.hits + ' 次 · 最高 ' + fmt(maxT))),
                h('div', { className: 'wl-drStat', title: before + '窗口内实际受到的有效治疗' }, h('div', { className: 'wl-drStatL' }, before + '受疗'), h('div', { className: 'wl-drStatV', style: { color: 'var(--wl-green)' } }, fmt(hp.total)), h('div', { className: 'wl-drStatS' }, '命中 ' + hp.hits + ' 次 · 过量 ' + fmt(hp.overheal))),
                h('div', { className: 'wl-drStat', title: before + '承伤总量 − 有效受疗总量' }, h('div', { className: 'wl-drStatL' }, before + '净承伤'), h('div', { className: 'wl-drStatV', style: { color: net > 0 ? 'var(--wl-red)' : 'var(--wl-green)' } }, (net > 0 ? '-' : '') + fmt(Math.abs(net))), h('div', { className: 'wl-drStatS' }, '承伤 − 有效治疗')),
                h('div', { className: 'wl-drStat' }, h('div', { className: 'wl-drStatL' }, '施法次数'), h('div', { className: 'wl-drStatV' }, String((r.casts || []).length)), h('div', { className: 'wl-drStatS' }, before + ' ' + (r.windowSec || 15) + ' 秒内'))
              ),
              h('div', { className: 'wl-drReplay' },
                h('div', { className: 'wl-drCtl' },
                  h('button', { type: 'button', className: 'wl-drBtn' + (playing ? ' is-on' : ''), onClick: togglePlay, disabled: !len, title: playing ? '暂停回放' : '从当前进度逐事件回放' }, playing ? '⏸ 暂停' : (step >= len && len > 0 ? '▶ 重播' : '▶ 播放')),
                  h('button', { type: 'button', className: 'wl-drBtn', onClick: function () { setPlaying(false); setStep(0); }, disabled: !len, title: '回到窗口开头' }, '⏮ 回到开头'),
                  h('button', { type: 'button', className: 'wl-drBtn', onClick: function () { setPlaying(false); setStep(len); }, disabled: !len, title: '跳到阵亡瞬间' }, '⏭ 跳到阵亡'),
                  h('span', { className: 'wl-drStep' }, step + ' / ' + len + ' 个事件' + (step > 0 && timeline[step - 1] ? ' · 回放至 ' + (Math.round(num(timeline[step - 1].rel) * 10) / 10) + 's' : ''))
                ),
                h('input', { type: 'range', className: 'wl-drRange', min: 0, max: Math.max(0, len), step: 1, value: Math.min(step, len), onChange: function (e) { setPlaying(false); setStep(Math.max(0, Math.min(len, Number(e.target.value) || 0))); }, 'aria-label': '阵亡回放进度', disabled: !len }),
                h('div', { className: 'wl-drCum' },
                  h('span', null, '已发生承伤 ', h('b', { className: 'is-bad' }, '-' + exact(dealt))),
                  h('span', null, '已发生有效受疗 ', h('b', { className: 'is-good' }, '+' + exact(healed))),
                  h('span', null, '施法 ', h('b', null, String(castsDoneCount)), ' 次')
                )
              ),
              h('div', { className: 'wl-drTimeline' },
                len ? timeline.map(function (e, i) {
                  var cls = 'wl-drEv is-' + e.kind + (i >= step ? ' is-future' : '') + (i === step - 1 ? ' is-now' : '');
                  var label = e.kind === 'damage' ? '承伤' : e.kind === 'heal' ? '受疗' : '施法';
                  return h('div', { key: i + '|' + e.kind + '|' + e.t, className: cls },
                    h('span', { className: 'wl-drEvT' }, (Math.round(num(e.rel) * 10) / 10) + 's'),
                    h('span', { className: 'wl-drEvTag' }, label),
                    h('span', { className: 'wl-drEvText' }, evText(e)),
                    e.kind === 'damage' ? h('span', { className: 'wl-drEvAmt is-damage' }, '-' + exact(e.amount) + (e.crit ? ' ✦' : '')) : e.kind === 'heal' ? h('span', { className: 'wl-drEvAmt is-heal' }, '+' + exact(e.amount)) : null
                  );
                }) : h('div', { className: 'wl-empty', style: { padding: '12px 4px' } }, '日志在' + before + '窗口内没有可回放的承伤 / 受疗 / 施法事件'),
                h('div', { className: 'wl-drDeathMark' }, '阵亡：' + curDeath.name + ' · ' + (curDeath.clock || ''))
              ),
              h('div', { className: 'wl-drCols' },
                abilityCol('承伤构成', tp.abilities, 'var(--wl-red)'),
                abilityCol('受疗构成', hp.abilities, 'var(--wl-green)')
              ),
              h('div', { className: 'wl-drFoot' },
                h('span', { className: 'wl-drNote' }, '口径：死亡前 ' + (r.windowSec || 15) + ' 秒内该玩家实际承伤、有效受疗与成功施法（时间线最多 200 条）。实际覆盖 ' + (r.actualSec !== undefined ? r.actualSec : '?') + ' 秒；“无记录”不等于无伤害，需结合首领机制判断。'),
                h('button', { type: 'button', className: 'wl-btn is-primary wl-aiBtn', onClick: function () { if (props.onAsk) props.onAsk(buildDeathPrompt(data, order)); } }, h(AIIcon), '让 DSH 深挖这次阵亡')
              )
            )
        )
      );
    }

    function ComparePanel(props) {
      var d = props.data;
      var M = METRICS[props.metric] || METRICS.damage;
      var st = useState(false); var showAll = st[0], setShowAll = st[1];
      useEffect(function () { setShowAll(false); }, [d && d.a && d.a.file, d && d.a && d.a.seg && d.a.seg.id, d && d.b && d.b.file, d && d.b && d.b.seg && d.b.seg.id, props.metric]);
      var files = props.files || [];
      var segs = props.cmpSegments || [];
      var rows = d ? (d.rows || []) : [];
      var shown = showAll ? rows : rows.slice(0, 20);

      function sideCard(side, isB) {
        var total = side.totals || {};
        return h('div', { className: 'wl-cmpSide' + (isB ? ' is-b' : '') },
          h('div', { className: 'wl-cmpSideTop' },
            h('span', { className: 'wl-cmpTag' + (isB ? ' is-b' : '') }, isB ? 'B · 对比' : 'A · 当前'),
            h('span', null, isB ? '对比对象' : '基准 / 当前查看')
          ),
          h('div', { className: 'wl-cmpSideFile', title: side.fileName }, side.fileName),
          h('div', { className: 'wl-cmpSideFight' },
            h('span', null, '#', h('b', null, side.seg.id)),
            h('span', null, side.seg.isEncounter ? (side.seg.success === 1 ? '击杀' : '失败') : '完整日志'),
            h('span', null, '时长 ', h('b', null, clock(side.seg.durationSec))),
            side.seg.isEncounter ? h('span', null, '团队 ', h('b', null, (side.seg.groupSize || '--') + ' 人')) : null,
            h('span', null, side.seg.startClock || '')
          ),
          h('div', { className: 'wl-cmpSideFight', style: { marginTop: '4px' } }, h('span', { title: side.seg.name }, '「' + side.seg.name + '」')),
          h('div', { className: 'wl-cmpSideTotal' }, h('span', null, M.totalLabel + ' · 阵亡 ' + (total.deaths || 0) + ' 次'), h('b', null, fmt(total[M.totalKey] || 0)))
        );
      }
      function th(label, i) { return h('th', { key: label + i, className: i === 0 ? 'is-left' : '' }, label); }

      return h('div', { className: 'wl-card wl-cmpCard' },
        h('div', { className: 'wl-cardHead' },
          h('div', { className: 'wl-cardTitle' }, '双日志 / 双战斗对比', props.loading ? h('span', { className: 'wl-cardNote', style: { fontWeight: 400 } }, '计算中…') : null),
          h('div', { className: 'wl-cmpControls' },
            h('span', { className: 'wl-cmpTag is-b' }, 'B 侧'),
            h('select', { className: 'wl-select', value: props.cmpFile, title: props.cmpFile, onChange: function (e) { props.onFile(e.target.value); }, 'aria-label': '选择对比日志' },
              files.map(function (f) { return h('option', { key: f.path, value: f.path }, f.name + ' · ' + (f.mtimeText || '').slice(5, 16)); })
            ),
            h('select', { className: 'wl-select', value: props.cmpSeg, onChange: function (e) { props.onSeg(e.target.value); }, 'aria-label': '选择对比战斗段' },
              h('option', { value: 'auto' }, '自动（同日志上一场 / 跨日志最新）'),
              segs.map(function (sg, i) {
                var label = '#' + sg.id + ' ' + (sg.isEncounter ? (sg.name + (sg.success === 1 ? ' ✓' : ' ✗')) : '全部记录') + ' · ' + clock(sg.durationSec);
                return h('option', { key: sg.id !== undefined ? sg.id : i, value: String(sg.id) }, label);
              })
            ),
            h('button', { type: 'button', className: 'wl-btn', onClick: props.onSwap, title: '把当前查看的 A 与对比的 B 对调' }, '⇄ 交换 A/B'),
            h('button', { type: 'button', className: 'wl-btn' + (props.loading ? ' is-spin' : ''), onClick: props.onRefresh, title: '重新计算对比' }, h(RefreshIcon), '刷新对比')
          )
        ),
        h('div', { className: 'wl-cardBody' },
          props.error ? h('div', { className: 'wl-err' }, '对比失败：' + props.error, h('button', { type: 'button', className: 'wl-btn', onClick: props.onRefresh }, '重试'))
            : !d ? h('div', { className: 'wl-loading' }, h('div', { className: 'wl-spinner' }), '正在对比两场战斗…')
            : h('div', { style: { opacity: props.loading ? 0.65 : 1, transition: 'opacity .15s' } },
              h('div', { className: 'wl-cmpSides' }, sideCard(d.a, false), sideCard(d.b, true)),
              h('div', { className: 'wl-tableWrap' },
                h('table', { className: 'wl-table wl-cmpTable' },
                  h('thead', null, h('tr', null, ['玩家', M.rateLabel + ' A', M.rateLabel + ' B', 'Δ ' + M.rateLabel, '变化', M.totalLabel + ' A', M.totalLabel + ' B', '阵亡 A→B'].map(th))),
                  h('tbody', null, shown.length ? shown.map(function (r) {
                    var c = colorFor(r.guid || r.name);
                    var n = splitName(r.name);
                    var tone = deltaTone(r.delta, props.metric);
                    var pctText = r.inA && r.inB ? (r.pct === null ? (r.valueA === 0 ? (r.valueB > 0 ? '新增' : '0.0%') : '—') : signedPct(r.pct)) : '—';
                    var a = r.a, b = r.b;
                    var deathsNode = r.inA && r.inB ? (String((a && a.deaths) || 0) + ' → ' + String((b && b.deaths) || 0)) : (r.inA ? String((a && a.deaths) || 0) + ' → —' : '— → ' + String((b && b.deaths) || 0));
                    return h('tr', { key: r.key || r.guid || r.name },
                      h('td', { className: 'is-left' }, h('div', { className: 'wl-playerCell' },
                        h('span', { className: 'wl-pDot', style: { background: c } }),
                        h('span', { className: 'wl-pName', title: r.name }, n.main),
                        n.rest ? h('span', { className: 'wl-pRest', title: r.name }, n.rest) : null,
                        !r.inA ? h('span', { className: 'wl-cmpBadge' }, '仅 B') : null,
                        !r.inB ? h('span', { className: 'wl-cmpBadge' }, '仅 A') : null
                      )),
                      h('td', null, r.inA ? fmt(r.valueA) : '—'),
                      h('td', null, r.inB ? h('b', null, fmt(r.valueB)) : '—'),
                      h('td', { className: tone }, r.delta === null || r.delta === undefined ? '—' : signedNum(r.delta)),
                      h('td', { className: tone }, pctText),
                      h('td', null, r.inA && a ? fmt(a.total) : '—'),
                      h('td', null, r.inB && b ? fmt(b.total) : '—'),
                      h('td', { className: (a && a.deaths) || (b && b.deaths) ? 'wl-danger' : 'wl-dim' }, deathsNode)
                    );
                  }) : h('tr', null, h('td', { colSpan: 8, className: 'wl-empty' }, '两场战斗都没有可对比的玩家数据')))
                )
              ),
              rows.length > 20 ? h('div', { style: { textAlign: 'center', marginTop: '9px' } },
                h('button', { type: 'button', className: 'wl-drBtn', onClick: function () { setShowAll(!showAll); } }, showAll ? '收起，仅显示前 20 名' : '显示全部 ' + rows.length + ' 名')
              ) : null,
              h('div', { className: 'wl-cmpFoot' },
                h('span', null, '匹配 ' + d.matched + ' 人 · 仅 A ' + d.onlyA + ' · 仅 B ' + d.onlyB + ' · 按较高值排序 · 跨日志优先 GUID，其次角色名/唯一基名'),
                h('span', null, '当前指标：' + M.label + '（' + M.rateLabel + ' / ' + M.totalLabel + '）· 绿色表示进步（DPS/HPS 上升，DTPS 下降），红色表示退步')
              )
            )
        )
      );
    }

    function Sparkline(props) {
      var series = props.series || { values: [], bucketSec: 1 };
      var vals = series.values || [];
      var b = Math.max(1, num(series.bucketSec));
      var off = Math.max(0, num(props.offsetSec));
      var tLabel = function (t) { return off > 0 ? '+' + clockT(t) : clock(t); };
      var W = 340, H = 78;
      var max = vals.reduce(function (m, v) { return Math.max(m, num(v)); }, 0) || 1;
      var n = vals.length;
      var barW = n > 0 ? Math.max(1, (W - 8) / n) : 0;
      var gap = n > 120 ? 0 : 0.6;
      var total = 0; vals.forEach(function (v) { total += num(v); });
      var avg = n > 0 ? total / n : 0;
      var avgY = H - 4 - (avg / max) * (H - 12);
      var peakIdx = 0; vals.forEach(function (v, i) { if (num(v) > num(vals[peakIdx])) peakIdx = i; });
      var rects = vals.map(function (v, i) {
        var hgt = Math.max(num(v) > 0 ? 1.2 : 0, (num(v) / max) * (H - 12));
        return h('rect', { key: i, x: 4 + i * ((W - 8) / n), y: H - 4 - hgt, width: Math.max(0.6, (W - 8) / n - gap), height: hgt, fill: props.color || '#c9a24b', opacity: 0.82 },
          h('title', null, tLabel(off + i * b) + ' · ' + exact(v) + (b > 1 ? '（' + b + ' 秒合计）' : ''))
        );
      });
      return h('div', null,
        h('svg', { className: 'wl-spark', viewBox: '0 0 ' + W + ' ' + H, preserveAspectRatio: 'none', role: 'img', 'aria-label': '每秒趋势图' },
          h('line', { x1: 4, x2: W - 4, y1: avgY, y2: avgY, stroke: 'currentColor', strokeOpacity: 0.28, strokeDasharray: '3 3', strokeWidth: 0.8 }),
          rects
        ),
        h('div', { className: 'wl-sparkMeta' },
          h('span', null, tLabel(off)),
          h('span', null, '峰值 ' + (n > 0 ? fmt(vals[peakIdx]) + (b > 1 ? ' / ' + b + 's' : ' / 秒') + ' @ ' + tLabel(off + peakIdx * b) : '—')),
          h('span', null, tLabel(off + Math.max(props.durationSec || 0, n * b)))
        )
      );
    }

    function PlayerPanel(props) {
      var d = props.detail;
      var tabSt = useState(props.metric || 'damage'); var tab = tabSt[0], setTab = tabSt[1];
      useEffect(function () { setTab(props.metric || 'damage'); }, [props.metric]);
      useEffect(function () {
        if (!d) return;
        var ids = [];
        ['damage', 'heal', 'taken'].forEach(function (k) { (d[k] || []).forEach(function (a) { ids.push(a.id); }); });
        (d.casts || []).forEach(function (c) { ids.push(c.id); });
        (d.auras || []).forEach(function (a) { ids.push(a.spellId); });
        wantSpellMeta(ids);
      }, [d]);
      if (props.error && !d) {
        return h('div', { className: 'wl-panel' }, h('div', { className: 'wl-panelInner' }, h('div', { className: 'wl-empty' }, '玩家详情加载失败：' + props.error)));
      }
      if (!d) {
        return h('div', { className: 'wl-panel' }, h('div', { className: 'wl-panelInner' },
          h('div', { className: 'wl-cardHead' }, h('div', { className: 'wl-cardTitle' }, '玩家详情')),
          h('div', { className: 'wl-empty' }, props.loading ? h('div', null, h('div', { className: 'wl-spinner' }), h('div', { style: { marginTop: '8px' } }, '正在读取玩家数据…')) : props.selectedGuid ? '该战斗段没有这名玩家的数据' : '在左侧排行中点击一名玩家查看详情')
        ));
      }
      var p = d.player || {};
      var M = METRICS[tab] || METRICS.damage;
      var col = colorFor(p.guid || p.name);
      var wr = props.wcl && props.wcl.available ? wclFindRow(props.wcl, p) : null;
      var prof = d.profile || (props.summary && props.summary.profiles && p.guid ? props.summary.profiles[p.guid] : null) || null;
      var sp = prof ? inferSpec(prof) : (wr ? inferSpec(wr) : null);
      var panelClass = prof && prof.className ? prof.className : (wr && wr.className ? wr.className : '');
      var clsColor = panelClass ? classColorFor(panelClass) : col;
      var panelSpecSource = prof && prof.specOverride ? '已按本地人工校正专精' : '本地技能构成推断，与最后一场 Boss 战统一';
      var panelSpecConf = (prof && prof.specConfidence) || (wr && wr.specConfidence);
      var panelSpecGuess = (prof && prof.specGuessZh) || (wr && wr.specGuessZh) || '';
      var panelName = splitName(p.name);
      var panelSpecTip = sp ? (sp.name + '（' + panelSpecSource + '）') : (panelClass && panelSpecConf === 'unknown' ? ('专精待确认' + (panelSpecGuess ? '，倾向 ' + panelSpecGuess : '') + '（证据不足，不评输出/治疗分）') : '');
      var panelNameTip = p.name + (panelClass ? (' · ' + panelClass + (panelSpecTip ? (' · ' + panelSpecTip) : '')) : '');
      var panelNameStyle = panelClass ? { color: 'color-mix(in srgb, ' + clsColor + ' 76%, var(--wl-text))' } : null;
      var n = splitName(p.name);
      var rate = num(p[M.rateKey]);
      var total = num(p[M.totalKey]);
      var win = d.window && d.window.active ? d.window : null;
      var dur = Math.max(num(win ? win.durationSec : (d.seg && d.seg.durationSec)), 0.001);
      var heroLabel = M.rateLabel;
      var heroVal = exact(rate);
      var heroSub = M.totalLabel + ' ' + exact(total);
      var kpis;
      if (tab === 'damage') {
        kpis = [['暴击率', pct(d.damageCritPct)], ['最高单击', exact(d.maxHit)], ['过量击杀', exact(d.overkill)], ['伤害总量', exact(p.damage)], ['DPS', exact(p.dps)], ['活跃时长', clock(p.activeSec)]];
      } else if (tab === 'heal') {
        kpis = [['暴击率', pct(d.healCritPct)], ['过量治疗', exact(p.overheal)], ['过量占比', pct(num(p.overheal) / Math.max(num(p.heal) + num(p.overheal), 1) * 100)], ['治疗总量', exact(p.heal)], ['HPS', exact(p.hps)], ['活跃时长', clock(p.activeSec)]];
      } else {
        kpis = [['最高一击', exact(d.takenMax)], ['DTPS', exact(p.dtps)], ['承伤总量', exact(p.taken)], ['阵亡', String(p.deaths || 0)], ['打断', String(p.interrupts || 0)], ['驱散', String(p.dispels || 0)]];
      }
      var abList = tab === 'damage' ? d.damage : tab === 'heal' ? d.heal : d.taken;
      abList = abList || [];
      var abMax = abList.reduce(function (m, a) { return Math.max(m, num(a.total)); }, 0) || 1;
      var buffs = (d.auras || []).filter(function (a) { return a.type === 'BUFF'; }).slice(0, 6);
      var debuffs = (d.auras || []).filter(function (a) { return a.type !== 'BUFF'; }).slice(0, 6);
      var targetKey = tab === 'damage' ? 'damage' : tab === 'heal' ? 'heal' : '';
      var targetTitle = tab === 'damage' ? '伤害输出目标占比' : '治疗目标占比';
      var targetAll = targetKey && d.targets && d.targets[targetKey] ? d.targets[targetKey].slice().sort(function (a, b) { return num(b.total) - num(a.total); }) : [];
      var targetRows = targetAll.slice(0, 10);
      if (targetAll.length > 10) {
        var targetRest = targetAll.slice(10);
        var restTotal = 0; var restHits = 0; var restPct = 0;
        targetRest.forEach(function (x) { restTotal += num(x.total); restHits += num(x.hits); restPct += num(x.pct); });
        targetRows.push({ name: '其他 ' + targetRest.length + ' 个目标', total: restTotal, hits: restHits, pct: Math.round(restPct * 10) / 10, other: true });
      }
      var targetMax = targetRows.reduce(function (m, x) { return Math.max(m, num(x.total)); }, 0) || 1;

      return h('div', { className: 'wl-panel' }, h('div', { className: 'wl-panelInner', style: { opacity: props.loading ? 0.65 : 1, transition: 'opacity .15s' } },
        h('div', { className: 'wl-pHead' },
          h('span', { className: 'wl-pStripe', style: { background: clsColor } }),
          h('div', { className: 'wl-pTitleRow' },
      sp ? h(SpecBadge, { spec: sp, color: clsColor, title: panelClass + ' · ' + sp.name + '（' + panelSpecSource + '）' }) : null,
            h('div', { className: 'wl-pName', title: panelNameTip, style: panelNameStyle }, panelName.main)
          ),
          h('div', { className: 'wl-pRest' + (sp ? ' has-icon' : '') }, panelName.rest || (p.guid || '')),
          h('div', { className: 'wl-pHero' },
            h('div', null,
              h('div', { style: { fontSize: '10.5px', color: 'var(--wl-sub)', letterSpacing: '.4px' } }, heroLabel),
              h('div', { className: 'wl-pHeroV' }, heroVal)
            ),
            h('div', { className: 'wl-pHeroL' },
              heroSub,
              h('br'),
              tab === 'heal' ? ('过量 ' + exact(p.overheal)) : ('死亡 ' + String(p.deaths || 0))
            )
          )
        ),
        h('div', { className: 'wl-pTabs' }, ['damage', 'heal', 'taken'].map(function (k) {
          return h('button', { key: k, type: 'button', className: 'wl-pTab' + (tab === k ? ' is-on' : ''), onClick: function () { setTab(k); } }, METRICS[k].label);
        })),
        h('div', { className: 'wl-pBody' },
          h('div', { className: 'wl-subTitle' }, h('span', null, M.rateLabel + ' 时间线'), h('span', { style: { fontWeight: 400, color: 'var(--wl-sub)' } }, (win ? '仅选区 · ' : '') + '每格 ' + (d.series && d.series[tab] && d.series[tab].bucketSec > 1 ? d.series[tab].bucketSec + ' 秒' : '1 秒') + ' · 悬停看数值')),
          h(Sparkline, { series: d.series ? d.series[tab] : null, color: M.color, durationSec: dur, offsetSec: win ? win.fromSec : 0 }),
          h('div', { className: 'wl-kpis' }, kpis.map(function (k) {
            return h('div', { key: k[0], className: 'wl-kpi' }, h('div', { className: 'wl-kpiL' }, k[0]), h('div', { className: 'wl-kpiV', title: k[1] }, k[1]));
          })),
          h('div', { className: 'wl-subTitle' }, h('span', null, M.label + '技能构成'), h('span', { style: { fontWeight: 400, color: 'var(--wl-sub)' } }, abList.length + ' 项')),
          abList.length ? h('div', { className: 'wl-pAb' }, abList.slice(0, 10).map(function (a, i) {
            var tipStats = [['总量', exact(a.total) + '（' + pct(a.pct) + '）'], ['命中', exact(a.hits) + ' 次'], ['暴击率', pct(a.critPct)], ['平均', exact(a.avg)], ['最高', exact(a.max)]];
            return h('div', { key: (a.id || a.name) + i, className: 'wl-pAbRow' },
              h('span', { className: 'wl-pAbName' }, h(SpellInline, { id: a.id, name: a.name, stats: tipStats })),
              h('span', { className: 'wl-pAbVal' }, exact(a.total), h('span', { style: { color: 'var(--wl-sub)', fontWeight: 400, marginLeft: '5px' } }, pct(a.pct))),
              h('div', { className: 'wl-pAbTrack' }, h('div', { className: 'wl-pAbFill', style: { width: Math.max(2, pctOf(num(a.total), abMax)) + '%', background: M.color } }))
            );
          })) : h('div', { className: 'wl-empty', style: { padding: '12px 0' } }, '暂无该类型技能数据'),
          h('div', { className: 'wl-subTitle' }, h('span', null, '施法成功次数')),
          (d.casts || []).length ? h('div', { className: 'wl-chips' }, (d.casts || []).slice(0, 12).map(function (c, i) {
            return h('span', { key: i, className: 'wl-chip' },
              h(SpellInline, { id: c.id, name: c.name, stats: [['成功施放', exact(c.casts) + ' 次']] }),
              h('b', null, '×' + c.casts));
          })) : h('div', { className: 'wl-empty', style: { padding: '6px 0' } }, '暂无施法数据'),
          h('div', { className: 'wl-subTitle' }, h('span', null, '增益覆盖（BUFF）')),
          buffs.length ? buffs.map(function (a, i) {
            var auraStats = [['覆盖率', pct(a.pct)], ['覆盖时长', a.uptimeSec + ' 秒'], ['获得次数', a.apps + ' 次'], ['类型', '增益（BUFF）']];
            return h('div', { key: 'b' + i, className: 'wl-auraRow' },
              h('span', { className: 'wl-pAbName' }, h(SpellInline, { id: a.spellId, name: a.name, stats: auraStats })),
              h('span', { className: 'wl-auraMeta' }, pct(a.pct) + ' · ' + a.uptimeSec + 's · ' + a.apps + ' 次'),
              h('div', { className: 'wl-auraTrack' }, h('div', { className: 'wl-auraFill', style: { width: Math.min(100, num(a.pct)) + '%' } }))
            );
          }) : h('div', { className: 'wl-empty', style: { padding: '4px 0' } }, '暂无增益覆盖数据'),
          h('div', { className: 'wl-subTitle' }, h('span', null, '减益覆盖（DEBUFF）')),
          debuffs.length ? debuffs.map(function (a, i) {
            var debuffStats = [['覆盖率', pct(a.pct)], ['覆盖时长', a.uptimeSec + ' 秒'], ['获得次数', a.apps + ' 次'], ['类型', '减益（DEBUFF）']];
            return h('div', { key: 'd' + i, className: 'wl-auraRow' },
              h('span', { className: 'wl-pAbName' }, h(SpellInline, { id: a.spellId, name: a.name, stats: debuffStats })),
              h('span', { className: 'wl-auraMeta' }, pct(a.pct) + ' · ' + a.uptimeSec + 's · ' + a.apps + ' 次'),
              h('div', { className: 'wl-auraTrack' }, h('div', { className: 'wl-auraFill is-debuff', style: { width: Math.min(100, num(a.pct)) + '%' } }))
            );
          }) : h('div', { className: 'wl-empty', style: { padding: '4px 0' } }, '暂无减益覆盖数据'),
          ((d.interruptAb || []).length || (d.dispelAb || []).length) ? h('div', { className: 'wl-subTitle' }, h('span', null, '打断与驱散')) : null,
          ((d.interruptAb || []).length || (d.dispelAb || []).length) ? h('div', { className: 'wl-chips', style: { marginBottom: '2px' } },
            (d.interruptAb || []).slice(0, 6).map(function (x, i) { return h('span', { key: 'i' + i, className: 'wl-chip' }, '打断 ' + x.name, h('b', null, '×' + x.count)); }),
            (d.dispelAb || []).slice(0, 6).map(function (x, i) { return h('span', { key: 'd' + i, className: 'wl-chip' }, '驱散 ' + x.name, h('b', null, '×' + x.count)); })
          ) : null,
          targetKey ? h('div', { className: 'wl-targetBlock', role: 'group', 'aria-label': targetTitle }, [
            h('div', { key: 'head', className: 'wl-subTitle' },
              h('span', null, targetTitle),
              h('span', { style: { fontWeight: 400, color: 'var(--wl-sub)' } }, targetAll.length + ' 个目标 · ' + (tab === 'heal' ? '含护盾吸收' : '按有效伤害'))
            ),
            targetRows.length ? h('div', { key: 'chart', className: 'wl-tgtList', role: 'list', 'aria-label': targetTitle }, targetRows.map(function (t, i) {
              var targetColor = tab === 'heal' ? 'linear-gradient(90deg, #2f8c6a, #63c7a0)' : 'linear-gradient(90deg, #b65e38, #ef9b6b)';
              var targetLabel = t.other ? t.name : splitName(t.name).main;
              var targetTip = t.name + ' · ' + exact(t.total) + '（' + pct(t.pct) + '）· ' + exact(t.hits) + ' 次' + (tab === 'heal' ? ' · 含有效治疗与护盾吸收' : ' · 有效伤害');
              return h('div', { key: t.name + i, className: 'wl-tgtRow', role: 'listitem', title: targetTip, 'aria-label': targetLabel + ' ' + exact(t.total) + '，占比 ' + pct(t.pct) },
                h('div', { className: 'wl-tgtTop' },
                  h('span', { className: 'wl-tgtName' }, targetLabel),
                  h('span', { className: 'wl-tgtVal' }, exact(t.total)),
                  h('span', { className: 'wl-tgtPct' }, pct(t.pct))
                ),
                h('div', { className: 'wl-tgtTrack' }, h('div', { className: 'wl-tgtFill', style: { width: Math.max(1.5, Math.min(100, pctOf(num(t.total), targetMax))) + '%', background: targetColor } }))
              );
            })) : h('div', { key: 'empty', className: 'wl-empty', style: { padding: '4px 0' } }, tab === 'heal' ? '暂无治疗目标数据' : '暂无伤害输出目标数据')
          ]) : null
        )
      ));
    }

    /* ------------------------------ 主组件 ------------------------------ */

    function WoWLog(props) {
      var logsSt = useState(null); var logs = logsSt[0], setLogs = logsSt[1];
      var logsErrSt = useState(''); var logsErr = logsErrSt[0], setLogsErr = logsErrSt[1];
      var logsBusySt = useState(false); var logsBusy = logsBusySt[0], setLogsBusy = logsBusySt[1];
      var manualOpenSt = useState(false); var manualOpen = manualOpenSt[0], setManualOpen = manualOpenSt[1];
      var manualPathSt = useState(''); var manualPath = manualPathSt[0], setManualPath = manualPathSt[1];
      var manualBusySt = useState(false); var manualBusy = manualBusySt[0], setManualBusy = manualBusySt[1];
      var manualErrSt = useState(''); var manualErr = manualErrSt[0], setManualErr = manualErrSt[1];
      var fileSt = useState(function () { return readStored('dsh-wowlog.file', ''); }); var file = fileSt[0], setFile = fileSt[1];
      var segSt = useState('auto'); var seg = segSt[0], setSeg = segSt[1];
      var metricSt = useState(function () { var m = readStored('dsh-wowlog.metric', 'damage'); return METRICS[m] ? m : 'damage'; }); var metric = metricSt[0], setMetric = metricSt[1];
      var summarySt = useState(null); var summary = summarySt[0], setSummary = summarySt[1];
      var focusSt = useState('all'); var focus = focusSt[0], setFocus = focusSt[1];
      var sumErrSt = useState(''); var sumErr = sumErrSt[0], setSumErr = sumErrSt[1];
      var busySt = useState(false); var busy = busySt[0], setBusy = busySt[1];
      var selSt = useState(''); var selectedGuid = selSt[0], setSelectedGuid = selSt[1];
      var detailSt = useState(null); var detail = detailSt[0], setDetail = detailSt[1];
      var detailBusySt = useState(false); var detailBusy = detailBusySt[0], setDetailBusy = detailBusySt[1];
      var detailErrSt = useState(''); var detailErr = detailErrSt[0], setDetailErr = detailErrSt[1];
      var evTypeSt = useState('all'); var eventType = evTypeSt[0], setEventType = evTypeSt[1];
      var evSt = useState([]); var events = evSt[0], setEvents = evSt[1];
      var evCountSt = useState(0); var evCount = evCountSt[0], setEvCount = evCountSt[1];
      var evBusySt = useState(false); var evBusy = evBusySt[0], setEvBusy = evBusySt[1];
      var tickSt = useState(0); var tick = tickSt[0], setTick = tickSt[1];
      var rangeSt = useState(null); var range = rangeSt[0], setRange = rangeSt[1];
      var chatOpenSt = useState(function () {
        var saved = readStored(CHAT_OPEN_KEY, '');
        if (saved === '1') return true;
        if (saved === '0') return false;
        return typeof window !== 'undefined' && (window.innerWidth || 0) >= 1600;
      });
      var chatOpen = chatOpenSt[0], setChatOpen = chatOpenSt[1];
      var compareSt = useState(false); var compareOn = compareSt[0], setCompareOn = compareSt[1];
      var cmpFileSt = useState(''); var cmpFile = cmpFileSt[0], setCmpFile = cmpFileSt[1];
      var cmpSegSt = useState('auto'); var cmpSeg = cmpSegSt[0], setCmpSeg = cmpSegSt[1];
      var cmpSummarySt = useState(null); var cmpSummary = cmpSummarySt[0], setCmpSummary = cmpSummarySt[1];
      var cmpDataSt = useState(null); var cmpData = cmpDataSt[0], setCmpData = cmpDataSt[1];
      var cmpBusySt = useState(false); var cmpBusy = cmpBusySt[0], setCmpBusy = cmpBusySt[1];
      var cmpErrSt = useState(''); var cmpErr = cmpErrSt[0], setCmpErr = cmpErrSt[1];
      var chatErrSt = useState(''); var chatErr = chatErrSt[0], setChatErr = chatErrSt[1];
      var wclDataSt = useState(null); var wclData = wclDataSt[0], setWclData = wclDataSt[1];
      var wclBusySt = useState(false); var wclBusy = wclBusySt[0], setWclBusy = wclBusySt[1];
      var wclErrSt = useState(''); var wclErr = wclErrSt[0], setWclErr = wclErrSt[1];
      var wclReqSt = useState({ n: 0, force: false }); var wclReq = wclReqSt[0], setWclReq = wclReqSt[1];
      var wclPollSt = useState(0); var wclPoll = wclPollSt[0], setWclPoll = wclPollSt[1];
      var viewSt = useState(function () { return readStored('dsh-wowlog.view', 'detail') === 'overview' ? 'overview' : 'detail'; });
      var view = viewSt[0], setView = viewSt[1];
      var overviewSt = useState(null); var overviewData = overviewSt[0], setOverviewData = overviewSt[1];
      var overviewBusySt = useState(false); var overviewBusy = overviewBusySt[0], setOverviewBusy = overviewBusySt[1];
      var overviewErrSt = useState(''); var overviewErr = overviewErrSt[0], setOverviewErr = overviewErrSt[1];
      var overviewPollSt = useState(0); var overviewPoll = overviewPollSt[0], setOverviewPoll = overviewPollSt[1];
      var wclSegId = summary && summary.seg ? summary.seg.id : null;
      var wclEncId = summary && summary.seg ? Number(summary.seg.encounterId || 0) : 0;
      var wclIsEnc = !!(summary && summary.seg && summary.seg.isEncounter);
      var wclRangeActive = !!(summary && summary.window && summary.window.active);
      var mountedRef = useRef(true);

      useEffect(function () { ensureStyle(); mountedRef.current = true; return function () { mountedRef.current = false; }; }, []);

      // 日志列表
      useEffect(function () {
        var alive = true;
        setLogsBusy(true); setLogsErr('');
        apiFetch('/logs').then(function (d) {
          if (!alive) return;
          setLogs(d); setLogsBusy(false);
          setFile(function (prev) {
            var files = d.files || [];
            var found = files.filter(function (f) { return f.path === prev; })[0];
            var next = found ? prev : (files[0] ? files[0].path : '');
            if (next !== prev) { setSeg('auto'); setFocus('all'); setSummary(null); setSelectedGuid(''); setDetail(null); setEvents([]); setEventType('all'); }
            return next;
          });
        }).catch(function (e) { if (!alive) return; setLogsBusy(false); setLogsErr(errText(e)); });
        return function () { alive = false; };
      }, [tick]);

      // 持久化选择
      useEffect(function () { writeStored('dsh-wowlog.file', file || ''); }, [file]);
      useEffect(function () { writeStored('dsh-wowlog.metric', metric); }, [metric]);
      useEffect(function () { writeStored('dsh-wowlog.view', view); }, [view]);

      // 概览
      useEffect(function () {
        if (!file) return;
        var alive = true;
        setBusy(true); setSumErr('');
        var params = { file: file, seg: seg, metric: metric, top: 15, focus: focus };
        if (range) { params.from = range.from; params.to = range.to; }
        apiFetch('/summary', params).then(function (d) {
          if (!alive) return;
          setSummary(d); setBusy(false);
          var rows = d.rows || [];
          setSelectedGuid(function (prev) {
            if (d.focus && d.focus.kind === 'friend' && d.focus.key) return d.focus.key;
            if (prev && rows.some(function (r) { return r.guid === prev; })) return prev;
            return rows[0] ? rows[0].guid : '';
          });
        }).catch(function (e) {
          if (!alive) return;
          setBusy(false); setSumErr(errText(e)); setSummary(null);
          if (range) { setRange(null); setSumErr(''); }
        });
        return function () { alive = false; };
      }, [file, seg, metric, tick, range, focus]);

      // 玩家详情
      useEffect(function () {
        if (!file || !selectedGuid) { setDetail(null); setDetailBusy(false); setDetailErr(''); return; }
        var alive = true;
        setDetailBusy(true); setDetailErr(''); setDetail(null);
        var params = { file: file, seg: seg, guid: selectedGuid };
        if (range) { params.from = range.from; params.to = range.to; }
        apiFetch('/player', params).then(function (d) {
          if (!alive) return;
          setDetail(d); setDetailBusy(false);
        }).catch(function (e) { if (!alive) return; setDetailBusy(false); setDetailErr(errText(e)); });
        return function () { alive = false; };
      }, [file, seg, selectedGuid, tick, range]);

      // 关键事件
      useEffect(function () {
        if (!file) return;
        var alive = true;
        setEvBusy(true);
        var params = { file: file, seg: seg, type: eventType, limit: 120 };
        if (range) { params.from = range.from; params.to = range.to; }
        apiFetch('/events', params).then(function (d) {
          if (!alive) return;
          setEvents(d.events || []); setEvCount(num(d.count)); setEvBusy(false);
        }).catch(function () { if (!alive) return; setEvents([]); setEvCount(0); setEvBusy(false); });
        return function () { alive = false; };
      }, [file, seg, eventType, tick, range]);

      // 对比模式：B 侧的分段列表（用于下拉选择）
      useEffect(function () {
        if (!compareOn || !cmpFile) { setCmpSummary(null); return; }
        var alive = true;
        apiFetch('/summary', { file: cmpFile, seg: cmpSeg, metric: metric, top: 1 }).then(function (d) {
          if (alive) setCmpSummary(d);
        }).catch(function () { if (alive) setCmpSummary(null); });
        return function () { alive = false; };
      }, [compareOn, cmpFile, cmpSeg, metric, tick]);

      // 对比模式：A（当前查看） vs B（对比对象）
      useEffect(function () {
        if (!compareOn || !file || !cmpFile || !summary || !summary.seg) { setCmpData(null); setCmpBusy(false); setCmpErr(''); return; }
        var alive = true;
        setCmpBusy(true); setCmpErr('');
        var params = { fileA: file, segA: String(summary.seg.id), fileB: cmpFile, metric: metric };
        if (cmpSeg && cmpSeg !== 'auto') params.segB = String(cmpSeg);
        apiFetch('/compare', params).then(function (d) {
          if (!alive) return;
          setCmpData(d); setCmpBusy(false);
        }).catch(function (e) {
          if (!alive) return;
          setCmpBusy(false); setCmpErr(errText(e)); setCmpData(null);
        });
        return function () { alive = false; };
      }, [compareOn, file, summary, cmpFile, cmpSeg, metric, tick]);

      // WCL 排名任务只对整场 Boss 战生效；后端立即返回 进行中/等待额度 状态，
      // 前端轮询进度；任务完成后整份日志所有 Boss 场次同时变为可用。
      useEffect(function () {
        if (!file || compareOn || view === 'overview' || focus !== 'all' || !wclIsEnc || !wclEncId || wclRangeActive) { setWclBusy(false); return; }
        var alive = true;
        var req = wclReq;
        var timer = null;
        setWclBusy(true); setWclErr('');
        apiFetch('/wcl-estimate', { file: file, seg: String(wclSegId), force: req.force ? 1 : 0 }).then(function (d) {
          if (!alive) return;
          setWclData(d); setWclBusy(false);
          if (req.force) setWclReq(function (prev) { return prev.n === req.n ? { n: prev.n, force: false } : prev; });
          if (d && d.pending) {
            var waitingLong = !!(d.job && (d.job.waitReason === 'quota' || d.job.waitReason === 'budget') && (!d.job.nextRunAt || d.job.nextRunAt > Date.now() + 5000));
            timer = setTimeout(function () { if (alive && mountedRef.current) setWclPoll(function (p) { return p + 1; }); }, waitingLong ? 15000 : 4000);
          }
        }).catch(function (e) {
          if (!alive) return;
          setWclBusy(false); setWclErr(errText(e));
        });
        return function () { alive = false; if (timer) clearTimeout(timer); };
      }, [file, view, wclSegId, wclEncId, wclIsEnc, compareOn, wclRangeActive, tick, wclReq.n, wclPoll, focus]);

      // 全日志评分总览：只读同一个已冻结结果；尚未完成时跟随后台任务轮询。
      useEffect(function () {
        if (view !== 'overview' || !file) { setOverviewBusy(false); return; }
        var alive = true;
        var timer = null;
        setOverviewBusy(true); setOverviewErr('');
        apiFetch('/wcl-overview', { file: file }).then(function (d) {
          if (!alive) return;
          setOverviewData(d); setOverviewBusy(false);
          if (d && d.pending) {
            var waitingLong = d.reasonCode === 'quota' || d.reasonCode === 'budget';
            timer = setTimeout(function () { if (alive && mountedRef.current) setOverviewPoll(function (p) { return p + 1; }); }, waitingLong ? 15000 : 4000);
          }
        }).catch(function (e) {
          if (!alive) return;
          setOverviewBusy(false); setOverviewErr(errText(e));
        });
        return function () { alive = false; if (timer) clearTimeout(timer); };
      }, [view, file, tick, overviewPoll]);

      function chooseFile(next) {
        if (next === file) return;
        setWclData(null); setWclBusy(false); setWclErr('');
        setOverviewData(null); setOverviewBusy(false); setOverviewErr('');
        setRange(null); setFocus('all'); setFile(next || ''); setSeg('auto'); setSelectedGuid(''); setDetail(null); setEvents([]); setEventType('all'); setSummary(null); setSumErr('');
      }
      function chooseSeg(next) {
        if (String(next) === String(seg)) return;
        setWclData(null); setWclBusy(false); setWclErr('');
        setRange(null); setFocus('all'); setSeg(String(next)); setSummary(null); setSelectedGuid(''); setDetail(null); setEvents([]);
      }
      function chooseFocus(next) {
        var v = next || 'all';
        if (v === focus) return;
        setFocus(v); setSummary(null); setDetail(null); setEvents([]); setSumErr('');
      }
      function chooseMetric(next) {
        if (next === metric) return;
        setMetric(next);
      }
      function refresh() { setTick(tick + 1); }
      function toggleManualPanel() { setManualErr(''); setManualOpen(!manualOpen); }
      function closeManualPanel() { setManualErr(''); setManualOpen(false); }
      function addManualLog(rawPath) {
        var v = String(rawPath || '').trim();
        if (!v) { setManualErr('请输入或浏览选择日志文件'); return Promise.resolve(); }
        setManualBusy(true); setManualErr('');
        return apiPost('/logs/manual', { path: v }).then(function (d) {
          setManualBusy(false);
          if (d.listing) setLogs(d.listing);
          setManualPath('');
          setManualOpen(false);
          if (d.file && d.file.path) chooseFile(d.file.path);
          return d;
        }).catch(function (e) { setManualBusy(false); setManualErr(errText(e)); });
      }
      function browseManualLog() {
        setManualBusy(true); setManualErr('');
        return apiPost('/logs/pick', {}).then(function (d) {
          if (d.unsupported) { setManualBusy(false); setManualErr(d.message || '当前环境不支持系统文件选择框，请粘贴日志完整路径。'); return; }
          if (!d.path) { setManualBusy(false); return; }
          return addManualLog(d.path);
        }).catch(function (e) { setManualBusy(false); setManualErr(errText(e)); });
      }
      function removeManualLog(p) {
        setManualBusy(true); setManualErr('');
        return apiPost('/logs/manual/remove', { path: p }).then(function (d) {
          setManualBusy(false);
          if (d.listing) setLogs(d.listing);
          if (file === p) {
            var next = d.listing && d.listing.files && d.listing.files[0] ? d.listing.files[0].path : '';
            chooseFile(next);
          }
        }).catch(function (e) { setManualBusy(false); setManualErr(errText(e)); });
      }
      function toggleCompare() {
        if (compareOn) { setCompareOn(false); return; }
        if (!file) return;
        if (view === 'overview') setView('detail');
        setFocus('all'); setSummary(null);
        setChatErr('');
        if (range) { setRange(null); setSummary(null); }
        if (!cmpFile || !files.some(function (f) { return f.path === cmpFile; })) {
          var others = files.filter(function (f) { return f.path !== file; });
          setCmpFile(others.length ? others[0].path : file);
          setCmpSeg('auto');
          setCmpSummary(null);
          setCmpData(null);
          setCmpErr('');
        }
        setCompareOn(true);
      }
      function chooseCmpFile(next) {
        if (!next) return;
        setCmpFile(next); setCmpSeg('auto'); setCmpSummary(null); setCmpData(null); setCmpErr('');
      }
      function swapCompare() {
        if (!summary || !summary.seg || !cmpFile) return;
        var bInfo = (cmpData && cmpData.b) || null;
        var bSeg = bInfo && bInfo.seg ? bInfo.seg.id : (cmpSummary && cmpSummary.seg ? cmpSummary.seg.id : null);
        if (bSeg === null || bSeg === undefined) return;
        var aFile = file, aSeg = summary.seg.id;
        setWclData(null); setWclBusy(false); setWclErr('');
        setOverviewData(null); setOverviewBusy(false); setOverviewErr('');
        setRange(null); setFocus('all'); setFile(cmpFile); setSeg(String(bSeg)); setSummary(null); setSelectedGuid(''); setDetail(null); setEvents([]); setEventType('all'); setSumErr('');
        setCmpFile(aFile); setCmpSeg(String(aSeg)); setCmpSummary(null); setCmpData(null); setCmpErr('');
      }
      function selectRange(fromSec, toSec) {
        var dur = summary && summary.seg ? Math.max(num(summary.seg.durationSec), 0.001) : 0;
        if (!(dur > 0)) return;
        var a = Math.max(0, Math.min(dur, num(fromSec)));
        var b = Math.max(0, Math.min(dur, num(toSec)));
        if (!(b - a >= 0.05)) return;
        if (a <= 0.001 && b >= dur - 0.001) { setRange(null); return; }
        setRange({ from: Math.round(a * 100) / 100, to: Math.round(b * 100) / 100 });
      }
      function clearRange() { setRange(null); }
      function setChatDrawer(next) {
        writeStored(CHAT_OPEN_KEY, next ? '1' : '0');
        setChatOpen(next);
      }
      function toggleChatDrawer() { setChatDrawer(!chatOpen); }
      function askAI(prompt) {
        setChatErr('');
        try {
          if (!props || typeof props.openChatDraft !== 'function') throw new Error('当前 DSH 版本没有提供对话草稿接口（uiWorkspace.startSession）');
          props.openChatDraft(prompt);
        } catch (e) { setChatErr(errText(e)); }
      }

      var files = (logs && logs.files) || [];
      var manualFiles = (logs && logs.manualFiles) || [];
      var manualMissing = (logs && logs.manualMissing) || [];
      var segs = (summary && (summary.segments || [])) || [];

      return h('div', { className: 'wl-root' },
        h('div', { className: 'wl-main' },
        h('div', { className: 'wl-shell' },
          h('div', { className: 'wl-topbar' },
            h('div', { className: 'wl-brand' },
              h('div', { className: 'wl-logo' }, h(LogoIcon)),
              h('div', null, h('div', { className: 'wl-brandTitle' }, 'WoW 战斗日志工作台')),
              h('span', { className: 'wl-brandTag' }, 'WCL-STYLE')
            ),
            h('div', { className: 'wl-controls' },
              files.length ? h('select', { className: 'wl-select', value: file, title: file, onChange: function (e) { chooseFile(e.target.value); }, 'aria-label': '选择战斗日志' },
                files.map(function (f) {
                  var mb = Math.max(0.1, f.size / 1048576);
                  return h('option', { key: f.path, value: f.path, title: f.path }, (f.source === 'manual' ? '[手动] ' : '') + f.name + ' · ' + mb.toFixed(1) + ' MB · ' + (f.mtimeText || '').slice(5, 16));
                })
              ) : null,
              h('button', { type: 'button', className: 'wl-btn wl-manualToggle' + (manualOpen ? ' is-on' : ''), onClick: toggleManualPanel, title: '自动扫描保持开启；也可以手动挑选任意位置的 WoW 战斗日志', 'aria-expanded': manualOpen, 'aria-controls': 'dsh-wowlog-manual' }, '手动选择'),
              h('button', { type: 'button', className: 'wl-btn' + (compareOn ? ' is-on' : ''), onClick: toggleCompare, disabled: !file || !files.length, title: '选择另一份日志或战斗段与当前战斗并排对比', 'aria-pressed': compareOn }, '⇄ 对比模式'),
              h('button', { type: 'button', className: 'wl-btn wl-chatToggle' + (chatOpen ? ' is-on' : ''), onClick: toggleChatDrawer, title: chatOpen ? '收起右侧 AI 日志助手（保留当前对话）' : '打开右侧 AI 日志助手，直接对话分析当前战斗或选区', 'aria-pressed': chatOpen, 'aria-controls': 'dsh-wowlog-chat' }, h(AIIcon), 'AI 对话'),
              h('button', { type: 'button', className: 'wl-btn' + (logsBusy || busy ? ' is-spin' : ''), onClick: refresh, disabled: logsBusy, title: '重新扫描日志目录并刷新分析' }, h(RefreshIcon), '刷新')
            )
          ),

          manualOpen ? h('section', { id: 'dsh-wowlog-manual', className: 'wl-manualPanel', role: 'region', 'aria-label': '手动选择战斗日志', onKeyDown: function (e) { if (e.key === 'Escape') closeManualPanel(); } },
            h('div', { className: 'wl-manualHead' },
              h('div', null,
                h('div', { className: 'wl-manualTitle' }, '手动选择日志文件'),
                h('div', { className: 'wl-manualHint' }, '自动扫描继续运行；手动选中的日志会加入上方列表并保留到下次打开。只读取本机文件，不上传日志。')
              ),
              h('button', { type: 'button', className: 'wl-manualClose', onClick: closeManualPanel, title: '收起手动选择面板（已选日志与当前分析不受影响）' }, '收起')
            ),
            h('div', { className: 'wl-manualForm' },
              h('button', { type: 'button', className: 'wl-btn is-primary', onClick: browseManualLog, disabled: manualBusy, title: '打开系统文件选择框，挑选 WoWCombatLog*.txt 日志文件' }, manualBusy ? '请选择日志文件…' : '浏览本机文件…'),
              h('input', { type: 'text', className: 'wl-manualInput', value: manualPath, onChange: function (e) { setManualPath(e.target.value); if (manualErr) setManualErr(''); }, onKeyDown: function (e) { if (e.key === 'Enter') { e.preventDefault(); if (!manualBusy && manualPath.trim()) addManualLog(manualPath); } }, placeholder: '或粘贴日志完整路径，例如 D:\\WoWLogs\\WoWCombatLog-xxxx.txt', disabled: manualBusy, 'aria-label': '日志文件的完整路径', spellCheck: false, autoComplete: 'off' }),
              h('button', { type: 'button', className: 'wl-btn', onClick: function () { addManualLog(manualPath); }, disabled: manualBusy || !manualPath.trim(), title: '添加并打开这份日志文件' }, '添加并打开')
            ),
            manualErr ? h('div', { className: 'wl-manualErr', role: 'alert' }, manualErr) : null,
            (manualFiles.length || manualMissing.length) ? h('div', { className: 'wl-manualList' },
              h('span', null, '手动添加：'),
              manualFiles.map(function (p) {
                var f = files.filter(function (x) { return x.path === p; })[0];
                var nm = f ? f.name : p.split(/[\\/]/).pop();
                return h('span', { key: 'm-' + p, className: 'wl-manualChip', title: p },
                  h('span', { className: 'wl-manualChipName' }, nm),
                  h('button', { type: 'button', onClick: function () { removeManualLog(p); }, disabled: manualBusy, 'aria-label': '移除手动日志 ' + nm, title: '从手动列表移除（不会删除磁盘上的日志文件）' }, '移除')
                );
              }),
              manualMissing.map(function (m) {
                return h('span', { key: 'x-' + m.path, className: 'wl-manualChip is-missing', title: m.path },
                  h('span', { className: 'wl-manualChipName' }, m.name + '（找不到）'),
                  h('button', { type: 'button', onClick: function () { removeManualLog(m.path); }, disabled: manualBusy, 'aria-label': '移除已丢失的手动日志 ' + m.name, title: '日志文件当前不在该路径，可移除这条手动记录' }, '移除')
                );
              })
            ) : null
          ) : null,

          files.length ? h('div', { className: 'wl-viewBar' },
            h('div', { className: 'wl-viewNav', role: 'tablist', 'aria-label': '日志视图' },
              h('button', { type: 'button', role: 'tab', 'aria-selected': view === 'detail', className: 'wl-viewTab' + (view === 'detail' ? ' is-on' : ''), onClick: function () { setView('detail'); }, title: '当前场次的排名、技能、时间线与 WCL 单场曲线参考分' }, '单场详情'),
              h('button', { type: 'button', role: 'tab', 'aria-selected': view === 'overview', className: 'wl-viewTab' + (view === 'overview' ? ' is-on' : ''), onClick: function () { setView('overview'); }, title: '整份日志所有首领的 DPS / HPS 评分矩阵，不含坦克分' }, '全日志总览', h('span', { className: 'wl-viewNew' }, 'NEW'))
            ),
            h('span', { className: 'wl-viewHint' }, view === 'overview'
              ? '整份日志 · 所有首领场次 · 输出看 DPS / 治疗看 HPS · 坦克不列分'
              : '当前所选场次 · 伤害/治疗/承伤排行、时间线与技能构成')
          ) : null,

          view === 'overview' && file && files.length ? h('div', { id: 'dsh-wowlog-overview', role: 'tabpanel', 'aria-label': '全日志评分总览' },
            h(RankingOverview, {
              data: overviewData, busy: overviewBusy, error: overviewErr,
              fileName: (overviewData && overviewData.fileName) || file.split(/[\\/]/).pop(),
              onRefresh: function () { setOverviewPoll(function (p) { return p + 1; }); }
            })
          ) : null,

          chatErr ? h('div', { className: 'wl-chatErr' },
            h('span', null, '无法打开 DSH 对话：' + chatErr),
            h('button', { type: 'button', className: 'wl-btn', onClick: function () { setChatErr(''); } }, '关闭')
          ) : null,

          logsErr ? h('div', { className: 'wl-errBox' },
            h('div', { className: 'wl-err' }, '读取日志列表失败：' + logsErr, h('button', { type: 'button', className: 'wl-btn', onClick: refresh }, '重试'))
          ) : null,

          logs === null ? h('div', { className: 'wl-loading', style: { marginTop: '50px' } }, h('div', { className: 'wl-spinner' }), '正在扫描战斗日志…') : null,

          logs !== null && !files.length && !logsErr ? h('div', { className: 'wl-emptyBig' },
            h(LogoIcon),
            h('h3', null, '还没有找到战斗日志'),
            h('p', null, '先在游戏里输入 ', h('code', null, '/combatlog'), ' 开启战斗记录，打一场副本或首领战后，日志会生成在游戏目录的 Logs 文件夹。'),
            h('p', null, '插件会自动扫描 C–G 盘游戏目录下的 ', h('code', null, '\\Game\\World of Warcraft\\_forever_\\Logs'), '、', h('code', null, '_retail_\\Logs'), ' 等常见位置。'),
            h('p', null, '如果日志在别处，请设置环境变量 ', h('code', null, 'DSH_WOWLOG_DIRS'), ' 指向你的 Logs 目录（多个目录用分号分隔），重启 DSH 后点「重新扫描」。'),
            h('button', { type: 'button', className: 'wl-btn is-primary', onClick: refresh }, h(RefreshIcon), '重新扫描')
          ) : null,

          h('div', { className: 'wl-detailView', role: view === 'overview' ? undefined : 'tabpanel', 'aria-label': '单场详情', style: view === 'overview' ? { display: 'none' } : undefined },
          summary && summary.parse ? h('div', { className: 'wl-meta' },
            h('span', null, '格式 ', h('b', null, 'v' + (summary.header && summary.header.version !== undefined ? summary.header.version : '?')), ' · BUILD ', h('b', null, (summary.header && summary.header.build) || '?'), ' · PROJECT ', h('b', null, (summary.header && summary.header.projectId) || '?')),
            h('span', null, '解析 ', h('b', null, exact(summary.parse.totalLines)), ' 行 / ', h('b', null, exact(summary.parse.eventCount)), ' 事件 · ', summary.parse.loadMs + ' ms'),
            h('span', null, '记录时间 ', h('b', null, summary.range ? summary.range.startText : '?'), ' → ', (summary.range && summary.range.endText) || '?'),
            h('span', null, '玩家 ', h('b', null, exact(summary.parse.players)), ' 人')
          ) : null,

          summary && summary.warnings && summary.warnings.length ? h('div', { className: 'wl-warn' }, '提示：' + summary.warnings.join('；')) : null,

          summary ? h('div', null,
            h('div', { className: 'wl-hero' },
              h('div', { className: 'wl-heroRow' },
                h('div', { style: { minWidth: 0 } },
                  h('div', { className: 'wl-fightTitle' },
                    h('span', null, summary.seg.isEncounter ? summary.seg.name : '全部记录'),
                    h('span', { className: 'wl-badge ' + (!summary.seg.isEncounter ? 'is-neutral' : summary.seg.success === 1 ? 'is-kill' : 'is-fail') }, !summary.seg.isEncounter ? '完整日志' : summary.seg.success === 1 ? '击杀' : '失败'),
                    busy ? h('span', { className: 'wl-cardNote' }, '更新中…') : null
                  ),
                  h('div', { className: 'wl-fightSub' },
                    h('span', null, summary.seg.isEncounter ? ('开始 ' + (summary.seg.startClock || '--')) : ('记录于 ' + (summary.range ? summary.range.startText : '--'))),
                    h('span', null, '时长 ' + clock(summary.seg.durationSec)),
                    summary.seg.isEncounter ? h('span', null, '团队 ' + (summary.seg.groupSize || '--') + ' 人') : null,
                    summary.seg.isEncounter ? h('span', null, '难度 ID ' + (summary.seg.difficulty || '--')) : null,
                    h('span', null, '第 ' + (summary.seg.id || 0) + ' 段')
                  )
                ),
                h(MetricTabs, { value: metric, onChange: chooseMetric })
              ),
              h(SegmentChips, { segments: segs, value: seg, onChange: chooseSeg }),
              !compareOn && summary.seg.isEncounter ? h(FocusPicker, { summary: summary, metric: metric, onChange: chooseFocus }) : null
            ),
            !summary.available ? h('div', { className: 'wl-card wl-focusEmpty', role: 'status', 'aria-live': 'polite' },
              h('div', { className: 'wl-focusEmptyMark' }, '∅'),
              h('div', { className: 'wl-focusEmptyTitle' }, summary.unavailableMessage || '此项选择无数据参考'),
              summary.unavailableDetail ? h('div', { className: 'wl-focusEmptyDetail' }, summary.unavailableDetail) : null
            ) : h('div', null,
              h(StatCards, { summary: summary }),
              !compareOn ? h(TimelineCard, {
                timeline: summary.timeline, metric: metric, durationSec: summary.seg.durationSec,
                range: range, loading: busy, onSelect: selectRange, onClear: clearRange,
                focus: summary.focus
              }) : null,
              sumErr ? h('div', { className: 'wl-err' }, '分析失败：' + sumErr, h('button', { type: 'button', className: 'wl-btn', onClick: refresh }, '重试')) : null,
              compareOn ? h(ComparePanel, {
                data: cmpData, loading: cmpBusy, error: cmpErr, metric: metric,
                files: files, cmpFile: cmpFile, cmpSeg: cmpSeg,
                cmpSegments: (cmpSummary && cmpSummary.segments) || segs,
                onFile: chooseCmpFile,
                onSeg: function (next) { setCmpSeg(String(next)); },
                onSwap: swapCompare,
                onRefresh: refresh
              }) : summary.focus && summary.focus.kind === 'enemy' ? h('div', { className: 'wl-grid', style: { gridTemplateColumns: 'minmax(0,1fr)' } },
                h('div', { className: 'wl-col' },
                  h(FocusRankingCard, { summary: summary, metric: 'damage', selectedGuid: selectedGuid, onSelect: function (guid) { setSelectedGuid(guid); } }),
                  h(AbilityCard, { title: '目标承伤技能构成', list: (summary.abilities && summary.abilities.damage) || [], color: '#d0754a', metric: 'damage', breakdown: {} })
                )
              ) : h('div', { className: 'wl-grid' },
                h('div', { className: 'wl-col' },
                  summary.focus && summary.focus.kind === 'friend'
                    ? h(FocusRankingCard, { summary: summary, metric: metric, selectedGuid: selectedGuid, onSelect: function (guid) { setSelectedGuid(guid); } })
                    : h(RankingCard, { summary: summary, metric: metric, selectedGuid: selectedGuid, wcl: wclData, wclBusy: wclBusy, wclError: wclErr, rangeActive: wclRangeActive, onSelect: function (guid) { setSelectedGuid(guid); } }),
                  h(AbilityCard, {
                    title: summary.focus && summary.focus.kind === 'friend' ? (metric === 'damage' ? '个人伤害技能构成' : metric === 'heal' ? '个人治疗技能构成' : '个人承伤构成') : METRICS[metric].abilityTitle,
                    list: (summary.abilities && summary.abilities[metric]) || [], color: METRICS[metric].color, metric: metric, breakdown: summary.takenBreakdown
                  }),
                  !summary.focus || summary.focus.kind === 'all' ? h(EventsCard, { events: events, count: evCount, type: eventType, loading: evBusy, window: summary.window, onType: function (tp) { if (tp !== eventType) { setEventType(tp); } } }) : null
                ),
                h(PlayerPanel, { detail: detail, loading: detailBusy, error: detailErr, metric: metric, selectedGuid: selectedGuid, wcl: wclData, summary: summary })
              ),
              !compareOn && (!summary.focus || summary.focus.kind === 'all') ? h(DeathRecapCard, { file: file, summary: summary, tick: tick, onAsk: askAI }) : null,
              !compareOn && (!summary.focus || summary.focus.kind === 'all') && wclIsEnc && wclEncId ? h(WclCard, {
                data: wclData, busy: wclBusy, error: wclErr, metric: metric, rangeActive: wclRangeActive,
                region: (wclData && wclData.region) || 'TW',
                onRefresh: function () { setWclReq({ n: wclReq.n + 1, force: true }); }
              }) : null
            )
          ) : null,

          !summary && file && !sumErr && logs !== null ? h('div', { className: 'wl-loading', style: { marginTop: '36px' } }, h('div', { className: 'wl-spinner' }), busy ? '正在解析战斗日志，首次解析大文件约需几秒…' : '正在准备报告…') : null,

          sumErr && !summary ? h('div', { className: 'wl-errBox' },
            h('div', { className: 'wl-err' }, '分析失败：' + sumErr, h('button', { type: 'button', className: 'wl-btn', onClick: refresh }, '重试'))
          ) : null
          )
        )
        ),
        chatOpen ? h('button', { type: 'button', className: 'wl-chatScrim', onClick: function () { setChatDrawer(false); }, 'aria-label': '关闭 AI 日志助手', tabIndex: -1 }, null) : null,
        h(ChatBoundary, null, h(ChatPane, {
          sessions: props.sessions,
          workspaces: props.workspaces,
          open: chatOpen,
          onClose: function () { setChatDrawer(false); },
          summary: summary, detail: detail, metric: metric, range: range,
          compareOn: compareOn, cmpData: cmpData, cmpFile: cmpFile
        })),
        h(SpellTipLayer)
      );
    }

    var name = 'dsh-wowlog';
    var inject = ['slots', 'locale', 'uiWorkspace'];

    function apply(ctx) {
      // 外部 client 插件必须向 locale 服务注册自己的命名空间字典，否则 bind() 找不到 key，界面会直接显示 "panel.title"。
      var disposeLocale = null;
      try {
        if (ctx && ctx.locale && typeof ctx.locale.register === 'function') {
          disposeLocale = ctx.locale.register(NS, {
            zh: { 'panel.title': 'WoW 战斗日志', 'panel.short': '战斗日志' },
            en: { 'panel.title': 'WoW Combat Log', 'panel.short': 'Combat Log' }
          });
          if (disposeLocale && typeof ctx.effect === 'function') ctx.effect(function () { return disposeLocale; });
        }
        if (ctx && ctx.locale && typeof ctx.locale.bind === 'function') t = ctx.locale.bind(NS);
      } catch (e) { /* 退化为 key */ }
      if (!ctx || typeof ctx.inject !== 'function' || !ctx.slots) return;
      ctx.inject(['layout', 'uiWorkspace', 'sessions', 'workspaces'], function (pageCtx) {
        pageCtx.slots.inject('main', function () {
          var unregisterPage = pageCtx.slots.register({
            name: 'main', key: PANEL_ID, locale: NS,
            inject: function () {
              return {
                sessions: pageCtx.sessions,
                workspaces: pageCtx.workspaces,
                openChatDraft: function (prompt) {
                  var ws = pageCtx.uiWorkspace;
                  if (!ws || typeof ws.startSession !== 'function') throw new Error('uiWorkspace.startSession 不可用');
                  ws.startSession(undefined, { prompt: prompt, whenDraftExists: 'append' });
                }
              };
            }
          }, WoWLog);
          var stopSidebar = pageCtx.slots.inject('sidebar.panellist', function () {
            return pageCtx.slots.register({
              name: 'sidebar.panellist', id: PANEL_ID, order: 46,
              label: function () { return t('panel.title'); }, locale: NS
            }, SidebarIcon);
          });
          return function () { stopSidebar(); unregisterPage(); };
        });
      });
    }

    function SidebarIcon(props) {
      var size = (props && props.size) || 16;
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, focusable: false },
        h('path', { d: 'M4 20V11' }), h('path', { d: 'M9.4 20V5.5' }), h('path', { d: 'M14.8 20V12.5' }), h('path', { d: 'M20.2 20V8' }),
        h('path', { d: 'M3 20.5h18' }),
        h('path', { d: 'M3.8 6.6 8.4 2.8l2.1 4.1-3.4 2.4z', fill: 'currentColor', fillOpacity: .25 }),
        h('path', { d: 'M15.6 5.8 19 2l2.2 3.8-3.2 2.6z', fill: 'currentColor', fillOpacity: .25 })
      );
    }

    return { name: name, inject: inject, apply: apply, WoWLog: WoWLog, __test: { splitName: splitName, fmt: fmt, exact: exact, clock: clock, RankingOverview: RankingOverview, AbilityCard: AbilityCard, ensureStyle: ensureStyle, SpellInline: SpellInline, SpellTipLayer: SpellTipLayer } };
  }
});
