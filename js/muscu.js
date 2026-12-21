// Mode séance musculation : un écran par exercice (bloc en séries) ou par boucle (bloc en tours).
// - Chaque série se coche une fois faite. Reps et charge sont pré-remplies avec le programme et se
//   modifient sur la ligne (la modification est reprise par les séries suivantes prévues pareil).
// - Cocher une série lance le repos prévu (bips sur les 5 dernières secondes). Une série au temps
//   (gainage…) lance d'abord son compte à rebours, puis se coche seule.
// - « Suivant », « ← » et « Liste » : on passe d'un exercice à l'autre, dans l'ordre que l'on veut.
// - Seul le repos est chronométré ; la durée totale de la séance sert au bilan de la semaine.
import { esc, clone, uid, ymd, num, fmtClock } from './utils.js';
import { itemParts, loadText, qtyText } from './format.js';
import { getExercise } from './store.js';
import { I, openModal, modalHead, visualSmall } from './ui.js';
import { ensureAudio, tick, goBeep, alarm, BEEP_SECONDS } from './sound.js';

const UNIT = { reps: 'reps', time: 's', distance: 'm', cal: 'cal' };
const AFTER_LABEL = 'Repos avant l’exercice suivant';
const numText = (v) => String(+(Number(v) || 0).toFixed(2)).replace('.', ',');

function makeRow(it, v, o) {
  const value = Number(v.value) || 0;
  const load = Number(v.load) || 0;
  return { id: uid(), item: it, mode: it.mode || 'reps', tv: value, tl: load, value, load, done: false, ...o };
}

/**
 * Un écran par bloc : {kind:'sets'|'loop', bi, block, items, rows, rounds}.
 * Chaque ligne (row) est une série à cocher, avec le repos qui la suit.
 */
export function buildUnits(session) {
  const blocks = session.blocks || [];
  const units = [];
  blocks.forEach((b, bi) => {
    const after = bi < blocks.length - 1 ? Number(b.restAfter) || 0 : 0;
    if (b.type === 'sets') {
      const it = b.items?.[0];
      if (!it) return;
      const n = Math.max(1, Number(b.sets) || 1);
      const rows = [];
      for (let s = 0; s < n; s++) {
        const v = b.variable && it.perSet?.[s] ? it.perSet[s] : it;
        const last = s === n - 1;
        rows.push(makeRow(it, v, {
          round: 0, no: s + 1, label: `Série ${s + 1}/${n}`,
          rest: last ? after : Number(b.restBetween) || 0, restLabel: last ? AFTER_LABEL : 'Repos entre séries',
        }));
      }
      units.push({ kind: 'sets', bi, block: b, items: [it], rows, rounds: 1 });
    } else if (b.type === 'wod') {
      const items = b.items || [];
      if (!items.length) return;
      const R = Math.max(1, Number(b.rounds) || 1);
      const rb = Number(b.restBetween) || 0;
      const rows = [];
      for (let r = 0; r < R; r++) {
        items.forEach((it, i) => {
          const lastItem = i === items.length - 1;
          const lastRound = r === R - 1;
          let rest = Number(it.restAfter) || 0;
          let restLabel = 'Repos';
          if (lastItem && !lastRound) { rest = rb || rest; restLabel = 'Repos entre tours'; }
          else if (lastItem) { rest = after; restLabel = AFTER_LABEL; }
          rows.push(makeRow(it, it, { round: r, no: i + 1, label: `Tour ${r + 1}/${R} · ${i + 1}/${items.length}`, rest, restLabel }));
        });
      }
      units.push({ kind: 'loop', bi, block: b, items, rows, rounds: R });
    }
  });
  units.forEach((u, ui) => u.rows.forEach((r) => { r.ui = ui; }));
  return units;
}

const setLine = (r) => `${qtyText(r.mode, r.value)}${r.load > 0 ? ` × ${loadText(r.load)}` : ''}`;

/**
 * @param session séance (résolue)
 * @param opts {planEntryId, onEnd(result|null)}
 */
export function openMuscuPlayer(session, opts = {}) {
  const units = buildUnits(session);
  const allRows = units.flatMap((u) => u.rows);
  const root = document.getElementById('player-root');
  const el = document.createElement('div');
  el.className = 'player cat-muscu muscu';
  root.innerHTML = '';
  root.appendChild(el);
  document.body.style.overflow = 'hidden';

  // rest / work : {start, total (s), key, …} — un seul minuteur à la fois.
  const st = { started: false, u: 0, view: {}, startedAt: 0, rest: null, work: null, restSec: 0, fired: new Set() };
  let timer = null;
  let wakeLock = null;

  const now = () => Date.now();
  const findRow = (id) => allRows.find((r) => r.id === id);
  const doneCount = (u) => u.rows.filter((r) => r.done).length;
  const roundDone = (u, r) => u.rows.every((x) => x.round !== r || x.done);
  const curRound = (u) => {
    const r = u.rows.find((x) => !x.done);
    return r ? r.round : u.rounds - 1;
  };
  const viewRound = (ui) => st.view[ui] ?? curRound(units[ui]);
  const shownRows = (ui) => {
    const u = units[ui];
    if (u.kind === 'sets') return u.rows;
    const vr = viewRound(ui);
    return u.rows.filter((r) => r.round === vr);
  };

  async function lockScreen() {
    try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* ignore */ }
  }
  const onVis = () => { if (document.visibilityState === 'visible' && st.started) lockScreen(); };
  document.addEventListener('visibilitychange', onVis);
  const onKey = (e) => {
    if (e.key !== 'Escape' || document.querySelector('#modal-root .modal')) return;
    if (e.target.matches?.('input, textarea')) { e.target.blur(); return; }
    act('close');
  };
  document.addEventListener('keydown', onKey);

  function end(result) {
    clearInterval(timer);
    document.removeEventListener('visibilitychange', onVis);
    document.removeEventListener('keydown', onKey);
    try { wakeLock?.release(); } catch { /* ignore */ }
    el.remove();
    document.body.style.overflow = '';
    opts.onEnd?.(result);
  }

  // ---------- Minuteurs
  function stopRest() {
    if (!st.rest) return;
    st.restSec += Math.max(0, Math.min(st.rest.total, (now() - st.rest.start) / 1000));
    st.rest = null;
  }
  function startRest(row) {
    stopRest();
    if (!(row.rest > 0)) return;
    st.rest = { start: now(), total: row.rest, label: row.restLabel, rowId: row.id, key: uid() };
  }
  function setDone(row, done) {
    row.done = done;
    if (done) {
      delete st.view[row.ui]; // la boucle suit le tour en cours
      startRest(row);
    } else if (st.rest?.rowId === row.id) {
      stopRest();
    }
    draw();
  }
  function startWork(row) {
    if (st.work) st.work = null;
    stopRest();
    st.work = { start: now(), total: Math.max(1, row.value), rowId: row.id, key: uid() };
    draw();
  }
  /** Fin d'une série au temps : à la fin du décompte, ou plus tôt (temps réellement tenu). */
  function finishWork(early) {
    const w = st.work;
    if (!w) return;
    st.work = null;
    const row = findRow(w.rowId);
    if (early) row.value = Math.max(1, Math.round((now() - w.start) / 1000));
    setDone(row, true);
  }

  function nextHint() {
    const u = units[st.u];
    const cr = curRound(u);
    const next = u.rows.find((r) => !r.done && (u.kind === 'sets' || r.round === cr));
    if (next) return `À faire : ${u.kind === 'loop' ? `${next.item.name} · ` : ''}${next.label} · ${setLine(next)}`;
    if (allRows.every((r) => r.done)) return 'Toutes les séries sont faites : appuie sur « Terminer ».';
    return 'Exercice terminé : passe au suivant.';
  }

  function drawTimer() {
    const box = el.querySelector('[data-timer]');
    if (!box) return;
    if (st.work) {
      const row = findRow(st.work.rowId);
      box.className = 'm-timer work';
      box.innerHTML = `<div class="m-tl"><span class="kicker">${esc(row.item.name)} · ${esc(row.label)}</span><span class="m-tt" data-tt></span></div>
        <div class="m-tb"><button class="btn btn-sm" data-a="work-stop">■ Terminer</button></div>
        <div class="m-tp"><i data-tp></i></div>`;
    } else if (st.rest) {
      box.className = 'm-timer rest';
      box.innerHTML = `<div class="m-tl"><span class="kicker">${esc(st.rest.label)}</span><span class="m-tt" data-tt></span></div>
        <div class="m-tb"><button class="btn btn-sm" data-a="rest-add">+15 s</button><button class="btn btn-sm" data-a="rest-skip">Passer</button></div>
        <div class="m-tp"><i data-tp></i></div>`;
    } else {
      box.className = 'm-timer idle';
      box.innerHTML = `<span class="small">${esc(nextHint())}</span>`;
    }
    tickTimer();
  }

  function tickTimer() {
    const t = st.work || st.rest;
    if (!t) return;
    const elapsed = (now() - t.start) / 1000;
    const rem = t.total - elapsed;
    const tt = el.querySelector('[data-tt]');
    if (tt) tt.textContent = fmtClock(Math.ceil(Math.max(0, rem)));
    const tp = el.querySelector('[data-tp]');
    if (tp) tp.style.width = `${Math.min(100, (elapsed / t.total) * 100).toFixed(1)}%`;
    const sec = Math.ceil(rem);
    if (sec >= 1 && sec <= BEEP_SECONDS && rem > 0.05 && !st.fired.has(`${t.key}-${sec}`)) {
      st.fired.add(`${t.key}-${sec}`);
      tick();
    }
    if (rem <= 0) {
      goBeep();
      if (st.work) finishWork(false);
      else { stopRest(); drawTimer(); }
    }
  }

  // ---------- Affichage
  function rowHtml(u, r, cur) {
    const lead = u.kind === 'sets'
      ? `<span class="m-idx">S${r.no}</span>`
      : `<span class="m-idx m-ic">${visualSmall(r.item)}</span>`;
    const name = u.kind === 'loop' ? `<div class="m-name">${esc(r.item.name)}</div>` : '';
    const showLoad = r.load > 0 || u.rows.some((x) => x.item === r.item && x.tl > 0);
    const inputs = `<label class="m-in"><input type="text" inputmode="decimal" autocomplete="off" data-v="${r.id}" value="${numText(r.value)}" aria-label="${esc(UNIT[r.mode] || '')}"><span>${UNIT[r.mode] || ''}</span></label>`
      + (showLoad ? `<span class="m-x">×</span><label class="m-in"><input type="text" inputmode="decimal" autocomplete="off" data-l="${r.id}" value="${numText(r.load)}" aria-label="Charge en kg"><span>kg</span></label>` : '');
    const working = st.work?.rowId === r.id;
    let btn;
    if (r.done) btn = `<button class="m-check on" data-check="${r.id}" aria-label="Décocher">${I.check}</button>`;
    else if (r.mode === 'time') btn = `<button class="m-check play ${working ? 'on' : ''}" data-check="${r.id}" aria-label="${working ? 'Terminer' : 'Lancer le décompte'}">${working ? '■' : '▶'}</button>`;
    else btn = `<button class="m-check" data-check="${r.id}" aria-label="Série faite">${I.check}</button>`;
    return `<div class="m-row ${r.done ? 'done' : ''} ${r === cur ? 'cur' : ''}">${lead}<div class="m-mid">${name}<div class="m-ins">${inputs}</div></div>${btn}</div>`;
  }

  function drawReady() {
    const items = units.map((u) => {
      if (u.kind === 'sets') {
        const p = itemParts(u.items[0], u.block);
        return `<div><b>${esc(p.num)}</b> ${esc(p.name)}${p.load ? ` <span class="muted">${esc(p.load)}</span>` : ''}</div>`;
      }
      return `<div><b>${u.rounds} tour${u.rounds > 1 ? 's' : ''}</b> ${esc(u.items.map((i) => i.name).join(' → '))}</div>`;
    }).join('');
    el.innerHTML = `
      <div class="p-top"><button class="btn btn-icon" data-a="close" aria-label="Fermer">${I.close}</button><span class="p-session">${esc(session.name || 'Séance')}</span><span></span></div>
      <div class="p-body">
        <div class="kicker">Prêt ? · ${allRows.length} série${allRows.length > 1 ? 's' : ''}</div>
        <div class="outline p-stepno">${String(units.length).padStart(2, '0')}</div>
        <div class="title-caps" style="font-size:22px">${esc(session.name || '')}</div>
        <hr class="p-rule">
        <div class="p-items">${items}</div>
        <p class="small muted">Un écran par exercice, ou par boucle. Coche chaque série une fois faite : le repos démarre tout seul, avec des bips sur les 5 dernières secondes. Reps et charges sont pré-remplies : modifie-les si tu as fait autrement. « Liste » permet de changer d’exercice.</p>
      </div>
      <div class="p-controls" style="grid-template-columns:1fr"><button class="btn btn-primary" data-a="start" ${allRows.length ? '' : 'disabled'}>▶ Démarrer</button></div>`;
  }

  function draw() {
    if (!st.started) { drawReady(); return; }
    const ui = st.u;
    const u = units[ui];
    const N = units.length;
    const done = allRows.filter((r) => r.done).length;
    const rows = shownRows(ui);
    const cur = rows.find((r) => !r.done);
    let head;
    if (u.kind === 'sets') {
      const it = u.items[0];
      const ex = getExercise(it.exerciseId);
      const img = ex?.image ? `<img class="m-img" src="${ex.image}" alt="">` : `<span class="m-ico">${esc(it.icon || '')}</span>`;
      head = `<div class="kicker">Exercice ${ui + 1}/${N} · ${doneCount(u)}/${u.rows.length} séries</div>
        <div class="m-title">${img}<span>${esc(it.name)}</span></div>`;
    } else {
      const vr = viewRound(ui);
      head = `<div class="kicker">Exercice ${ui + 1}/${N} · boucle · tour ${vr + 1}/${u.rounds}</div>
        <div class="m-title"><span>Boucle · ${u.rounds} tour${u.rounds > 1 ? 's' : ''}</span></div>
        ${u.rounds > 1 ? `<div class="chips m-rounds">${Array.from({ length: u.rounds }, (_, r) => `<button type="button" class="chip ${r === vr ? 'on' : ''}" data-round="${r}">Tour ${r + 1}${roundDone(u, r) ? ' ✓' : ''}</button>`).join('')}</div>` : ''}`;
    }
    const last = ui === N - 1;
    el.innerHTML = `
      <div class="p-top">
        <button class="btn btn-icon" data-a="close" aria-label="Fermer">${I.close}</button>
        <span class="p-session">${esc(session.name || 'Séance')}</span>
        <span class="p-total">${done}/${allRows.length}</span>
      </div>
      <div class="p-progress"><i style="width:${allRows.length ? Math.round((done / allRows.length) * 100) : 0}%"></i></div>
      <div class="p-body m-body">
        ${head}
        <div class="m-rows">${rows.map((r) => rowHtml(u, r, cur)).join('')}</div>
      </div>
      <div class="m-timer" data-timer></div>
      <div class="p-controls">
        <button class="btn" data-a="prev" ${ui === 0 ? 'disabled' : ''} aria-label="Exercice précédent">←</button>
        <button class="btn" data-a="list">Liste</button>
        <button class="btn btn-primary" data-a="${last ? 'finish' : 'next'}">${last ? 'Terminer ✔' : 'Suivant →'}</button>
      </div>`;
    drawTimer();
  }

  function goUnit(i) {
    st.u = Math.max(0, Math.min(units.length - 1, i));
    draw();
    el.querySelector('.m-body')?.scrollTo(0, 0);
  }

  function openList() {
    openModal(`${modalHead('Exercices')}
      <div class="pick-list">${units.map((u, i) => {
        const n = doneCount(u);
        const tot = u.rows.length;
        const name = u.kind === 'sets' ? u.items[0].name : `Boucle · ${u.items.map((x) => x.name).join(', ')}`;
        const sub = u.kind === 'sets' ? `${tot} série${tot > 1 ? 's' : ''}` : `${u.rounds} tour${u.rounds > 1 ? 's' : ''} · ${tot} séries`;
        const status = n === tot ? '✓ Fait' : n ? `${n}/${tot}` : 'À faire';
        return `<button class="pick-row ${i === st.u ? 'm-li-cur' : ''}" data-unit="${i}"><span class="m-li-no">${String(i + 1).padStart(2, '0')}</span><span class="grow"><div class="nm">${esc(name)}</div><div class="small muted">${sub}</div></span><span class="small ${n === tot ? '' : 'muted'}"><b>${status}</b></span></button>`;
      }).join('')}</div>
      <button class="btn btn-block" data-finish style="margin-top:12px">${I.check} Terminer la séance</button>`, (m, closeModal) => {
      m.addEventListener('click', (e) => {
        const b = e.target.closest('[data-unit]');
        if (b) { closeModal(); goUnit(+b.dataset.unit); }
        if (e.target.closest('[data-finish]')) { closeModal(); act('finish'); }
      });
    });
  }

  // ---------- Résultat (même format qu'avant : une entrée « set » par série faite)
  function buildResult(complete) {
    const entries = [];
    units.forEach((u) => u.rows.forEach((r) => {
      if (!r.done) return;
      entries.push({
        k: 'set', bi: u.bi, bid: u.block.id || '', label: r.label, sec: 0,
        exerciseId: r.item.exerciseId || '', name: r.item.name, icon: r.item.icon || '',
        mode: r.mode, value: r.value, load: r.load, tv: r.tv, tl: r.tl,
      });
    }));
    const endedAt = now();
    const total = Math.max(0, Math.round((endedAt - st.startedAt) / 1000));
    const rest = Math.min(total, Math.round(st.restSec));
    return {
      id: uid(),
      v: 3,
      cat: 'muscu',
      sessionId: session.id || '',
      sessionName: session.name || 'Séance',
      planEntryId: opts.planEntryId || '',
      date: ymd(new Date(st.startedAt)),
      startedAt: st.startedAt,
      endedAt,
      complete,
      total,
      effort: total - rest,
      rest,
      rpe: null,
      note: '',
      entries,
      blocks: [],
      order: null,
      snapshot: clone(session),
    };
  }

  function act(a) {
    if (a === 'start') {
      ensureAudio();
      lockScreen();
      st.started = true;
      st.startedAt = now();
      timer = setInterval(tickTimer, 250);
      draw();
      return;
    }
    if (a === 'close') {
      if (!st.started) { end(null); return; }
      if (!confirm('Arrêter la séance ?')) return;
      stopRest();
      st.work = null;
      if (allRows.some((r) => r.done) && confirm('Enregistrer les séries déjà faites ? (séance marquée « incomplète »)')) end(buildResult(false));
      else end(null);
      return;
    }
    if (!st.started) return;
    if (a === 'finish') {
      const left = allRows.filter((r) => !r.done).length;
      if (left === allRows.length) {
        if (confirm('Aucune série cochée. Quitter la séance sans résultat ?')) end(null);
        return;
      }
      if (left && !confirm(`${left} série${left > 1 ? 's' : ''} non cochée${left > 1 ? 's' : ''}. Terminer quand même ?`)) return;
      stopRest();
      st.work = null;
      alarm();
      end(buildResult(left === 0));
      return;
    }
    if (a === 'next') goUnit(st.u + 1);
    if (a === 'prev') goUnit(st.u - 1);
    if (a === 'list') openList();
    if (a === 'rest-skip') { stopRest(); drawTimer(); }
    if (a === 'rest-add' && st.rest) { st.rest.total += 15; tickTimer(); }
    if (a === 'work-stop') finishWork(true);
  }

  el.addEventListener('click', (e) => {
    const chk = e.target.closest('[data-check]');
    if (chk) {
      const row = findRow(chk.dataset.check);
      if (row.done) setDone(row, false);
      else if (row.mode === 'time') {
        if (st.work?.rowId === row.id) finishWork(true);
        else startWork(row);
      } else setDone(row, true);
      return;
    }
    const rd = e.target.closest('[data-round]');
    if (rd) { st.view[st.u] = +rd.dataset.round; draw(); return; }
    const a = e.target.closest('[data-a]')?.dataset.a;
    if (a) act(a);
  });
  el.addEventListener('focusin', (e) => { if (e.target.matches('input')) e.target.select(); });
  el.addEventListener('input', (e) => {
    const t = e.target;
    const id = t.dataset.v || t.dataset.l;
    if (!id) return;
    const row = findRow(id);
    const isV = t.dataset.v != null;
    const key = isV ? 'value' : 'load';
    const tkey = isV ? 'tv' : 'tl';
    const v = Math.max(0, num(t.value, 0));
    row[key] = v;
    // Reprise par les séries suivantes du même exercice, pas encore faites et prévues avec la même valeur.
    for (const r of allRows.slice(allRows.indexOf(row) + 1)) {
      if (r.done || r.item !== row.item || r[tkey] !== row[tkey]) continue;
      r[key] = v;
      const inp = el.querySelector(`[data-${isV ? 'v' : 'l'}="${r.id}"]`);
      if (inp) inp.value = numText(v);
    }
    if (!st.rest && !st.work) drawTimer();
  });

  draw();
}
