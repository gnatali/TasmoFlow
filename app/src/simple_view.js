// SPDX-License-Identifier: GPL-3.0-only
// Simple mode of the automations: a dialog in sentences (When / If / Then / Else) where everything is
// picked in a list, nothing typed. A button's press is taught by pressing it. The logic is in
// simple_model.js; the automation it makes is the advanced editor's (auto_gen.js). Full interface only.
import { useState, useEffect } from 'preact/hooks';
import { html } from './html.js';
import { t } from './i18n.js';
import { Modal } from './rules_modal.js';
import { verbs } from './rules_editor.js';
import { learn } from './rules_guided_model.js';
import { VERBS, pickDevices, entities, entitiesOf, whenChoices, blankForm, problems, toAuto, toSimple, describeForm } from './simple_model.js';

const fill = (s, o) => s.replace(/\{(\w+)\}/g, (_, k) => o[k]);
const lower = s => s.charAt(0).toLowerCase() + s.slice(1);
const wkey = c => 'sm_w_' + String(c).replace(/^press:/, '');

// what happens to the trigger, in words ("is pressed twice", "sends Click = single")
const whatText = (choice, attr, value) => fill(t(wkey(choice)), { w: attr + ' = ' + value });

// the whole automation as a sentence, from describeForm()
export function sentence(f, s) {
  const p = describeForm(f, s);
  if (!p.who || !p.what.choice) return '';
  const vb = verbs();
  const acts = rows => rows.map(r => vb[r.verb] + ' ' + r.names.join(', ')).join(', ');
  let out = t('rule_when') + ' ' + p.who + ' ' + whatText(p.what.choice, p.what.attr, p.what.value);
  if (p.conds.length) out += ', ' + lower(t('rule_if')) + ' ' + p.conds.map(c => c.label + ' ' + t(c.on ? 'sm_isOn' : 'sm_isOff')).join(' ' + t(p.mode === 'any' ? 'rule_or' : 'au_and') + ' ');
  if (p.then.length) out += ', ' + lower(t('rule_then')) + ' ' + acts(p.then);
  if (p.else && p.else.length) out += ', ' + lower(t('rule_else')) + ' ' + acts(p.else);
  return out;
}

// One branch (Then / Else): rows of a verb and the devices it applies to
function Branch({ legend, rows, set, ents, remove }) {
  const put = (i, p) => set(rows.map((r, k) => (k === i ? { ...r, ...p } : r)));
  const vb = verbs();
  const group = kind => ents.filter(e => e.kind === kind);
  return html`<fieldset class="cmds"><legend>${legend}</legend>
    ${rows.map((r, i) => {
      const names = r.ents.map(id => (ents.find(e => e.id === id) || {}).label).filter(Boolean);
      return html`<div class="row tight cmdrow">
        <select aria-label=${legend + ' ' + t('sm_verb') + ' ' + (i + 1)} value=${r.verb} onChange=${e => put(i, { verb: e.target.value })}>
          ${VERBS.map(v => html`<option value=${v}>${vb[v]}</option>`)}
        </select>
        <details class="picks"><summary aria-label=${legend + ' ' + t('sm_pickDevices') + ' ' + (i + 1)}>${names.length ? names.join(', ') : t('sm_pickDevices')}</summary>
          ${['zigbee', 'tuya'].map(k => group(k).length ? html`<div class="pgroup">${t('sm_group_' + k)}</div>
            ${group(k).map(e => html`<label class="opt"><input type="checkbox" checked=${r.ents.includes(e.id)}
              onChange=${ev => put(i, { ents: ev.target.checked ? [...r.ents, e.id] : r.ents.filter(x => x !== e.id) })}/> ${e.label}</label>`)}` : null)}
        </details>
        ${rows.length > 1 ? html`<button class="b" aria-label=${t('sm_removeAction') + ' ' + legend + ' ' + (i + 1)} onClick=${() => set(rows.filter((_, k) => k !== i))}>×</button>` : null}
      </div>`;
    })}
    <div class="row tight"><button class="b" onClick=${() => set([...rows, { verb: 'On', ents: [] }])}>${t('sm_addAction')}</button>
      ${remove ? html`<button class="b" onClick=${remove}>${t('au_removeElse')}</button>` : null}</div>
  </fieldset>`;
}

// a: the automation (its id and switch are kept); onSave(automation); onAdvanced(automation): the same
// choices in the advanced editor
export function SimpleForm({ a, s, onSave, onAdvanced, onClose, busy, err }) {
  const [f, setF] = useState(() => toSimple(a, s) || { ...blankForm(), name: a.name || '' });
  const [learned, setLearned] = useState({});              // { 'press:twice': { attr, value } } taught by pressing
  const [listen, setListen] = useState(null);              // { base, choice }: waiting for the button
  const devs = pickDevices(s);
  const ents = entities(s);
  const dev = devs.find(d => d.id === f.when.dev);
  const mine = dev ? entitiesOf(dev, ents) : [];
  let choices = whenChoices(dev, s, learned);
  if (f.when.choice === 'press:other') choices = [{ id: 'press:other', kind: 'press', press: 'other', attr: f.when.attr, value: f.when.value }, ...choices];
  const putWhen = p => setF({ ...f, when: { ...f.when, ...p } });
  const put = p => setF({ ...f, ...p });

  const choose = (c, ent) => putWhen({ choice: c.id, attr: c.attr || '', value: c.value || '', ent: ent || (c.kind === 'on' || c.kind === 'off' ? (mine[0] || {}).id || '' : '') });
  const pickDevice = id => {
    const d = devs.find(x => x.id === id);
    const cs = whenChoices(d, s, learned);
    const c = cs[0];
    setListen(null);
    setLearned({});
    setF({ ...f, when: { dev: id, choice: c ? c.id : '', attr: (c && c.attr) || '', value: (c && c.value) || '', ent: c && (c.kind === 'on' || c.kind === 'off') ? (entitiesOf(d, ents)[0] || {}).id || '' : '' } });
  };

  // a message from the button while listening: it is the press taught for that choice
  const hit = listen && dev && dev.kind === 'zigbee' ? learn(s.events, listen.base, dev.addr, true) : null;
  useEffect(() => {
    if (!hit) return;
    if (hit.value === '') { setListen({ ...listen, base: hit.seq }); return; }      // not a value a rule can compare: keep listening
    setLearned({ ...learned, [listen.choice]: { attr: hit.attr, value: hit.value } });
    if (f.when.choice === listen.choice) setF({ ...f, when: { ...f.when, attr: hit.attr, value: hit.value } });
    setListen(null);
  }, [hit && hit.seq]);

  const errs = problems(f, s);
  const text = sentence(f, s);
  const auto = () => toAuto({ ...f, name: f.name.trim() || text.slice(0, 60) || t('sm_newName') }, s, a);
  const cond = f.cond;
  const stateRows = cond ? cond.items : [];

  return html`<${Modal} title=${t('sm_title')} onClose=${onClose} foot=${html`
      <button class="b" onClick=${() => onAdvanced(toAuto(f, s, a))}>${t('sm_advanced')}</button>
      <button class="b primary" disabled=${busy || errs.length > 0} onClick=${() => onSave(auto())}>${t('rule_save')}</button>`}>
    <div class="form">
      <label>${t('au_name')}<input class="grow" value=${f.name} aria-label=${t('au_name')} placeholder=${text.slice(0, 40)} onInput=${e => put({ name: e.target.value })}/></label>
      <p class="q">${t('sm_help')}</p>
      <fieldset class="cmds"><legend>${t('rule_when')}</legend>
        <div class="row tight">
          <select class="grow" aria-label=${t('sm_device')} value=${f.when.dev} onChange=${e => pickDevice(e.target.value)}>
            <option value="">${t('sm_pickDevice')}</option>
            ${['zigbee', 'tuya'].map(k => devs.some(d => d.kind === k) ? html`<optgroup label=${t('sm_group_' + k)}>
              ${devs.filter(d => d.kind === k).map(d => html`<option value=${d.id}>${d.label}</option>`)}</optgroup>` : null)}
          </select>
          ${mine.length > 1 && (f.when.choice === 'on' || f.when.choice === 'off') ? html`<select aria-label=${t('sm_switch')} value=${f.when.ent} onChange=${e => putWhen({ ent: e.target.value })}>
            ${mine.map(e => html`<option value=${e.id}>${e.label}</option>`)}</select>` : null}
        </div>
        ${dev ? html`<div role="radiogroup" aria-label=${t('rule_when')}>
          ${choices.map(c => html`<div class="row tight">
            <label class="opt"><input type="radio" name="sm-when" checked=${f.when.choice === c.id} onChange=${() => choose(c, f.when.ent)}/> ${c.press === 'other' ? whatText(c.id, c.attr, c.value) : t(wkey(c.id))}</label>
            ${c.kind === 'press' ? html`<span class="q">${c.attr ? (learned[c.id] ? fill(t('sm_taught'), { w: c.attr + ' = ' + c.value }) : c.attr + ' = ' + c.value) : t('sm_toLearn')}</span>
              ${c.press === 'other' ? null : listen && listen.choice === c.id ? html`<button class="b" onClick=${() => setListen(null)}>${t('sm_stop')}</button>`
                : html`<button class="b" aria-label=${t('sm_learn') + ' ' + t(wkey(c.id))} onClick=${() => { choose(c, f.when.ent); setListen({ base: s.events.length ? s.events[0].seq : 0, choice: c.id }); }}>${t('sm_learn')}</button>`}` : null}
          </div>`)}
        </div>
        ${listen ? html`<p class="q" role="status">${t('sm_listening')}</p>` : null}
        ${f.when.choice === 'conn' ? html`<p class="q">${t('sm_connNote')}</p>` : null}` : null}
      </fieldset>
      <fieldset class="cmds"><legend><label><input type="checkbox" checked=${!!cond}
        onChange=${e => put(e.target.checked ? { cond: { mode: 'all', items: [{ ent: '', on: true }] } } : { cond: null, else: null })}/> ${t('rule_if')}</label></legend>
        ${cond ? html`${stateRows.length > 1 ? html`<label>${t('au_mode')} <select aria-label=${t('au_mode')} value=${cond.mode} onChange=${e => put({ cond: { ...cond, mode: e.target.value } })}>
            <option value="all">${t('au_all')}</option><option value="any">${t('au_any')}</option></select></label>` : null}
          ${stateRows.map((it, i) => html`<div class="row tight cmdrow">
            <select aria-label=${t('sm_state') + ' ' + (i + 1)} value=${it.ent} onChange=${e => put({ cond: { ...cond, items: stateRows.map((y, k) => (k === i ? { ...y, ent: e.target.value } : y)) } })}>
              <option value="">${t('sm_pickDevice')}</option>
              ${['zigbee', 'tuya'].map(k => ents.some(e => e.kind === k) ? html`<optgroup label=${t('sm_group_' + k)}>
                ${ents.filter(e => e.kind === k).map(e => html`<option value=${e.id}>${e.label}</option>`)}</optgroup>` : null)}
            </select>
            <select aria-label=${t('sm_state') + ' ' + (i + 1) + ' : ' + t('rule_operator')} value=${it.on ? '1' : '0'} onChange=${e => put({ cond: { ...cond, items: stateRows.map((y, k) => (k === i ? { ...y, on: e.target.value === '1' } : y)) } })}>
              <option value="1">${t('sm_isOn')}</option><option value="0">${t('sm_isOff')}</option>
            </select>
            ${stateRows.length > 1 ? html`<button class="b" aria-label=${t('sm_removeCond') + ' ' + (i + 1)} onClick=${() => put({ cond: { ...cond, items: stateRows.filter((_, k) => k !== i) } })}>×</button>` : null}
          </div>`)}
          <div class="row tight"><button class="b" onClick=${() => put({ cond: { ...cond, items: [...stateRows, { ent: '', on: true }] } })}>${t('sm_addCond')}</button></div>`
        : html`<span class="q">${t('rule_noCond')}</span>`}
      </fieldset>
      <${Branch} legend=${t('rule_then')} rows=${f.then} set=${rows => put({ then: rows })} ents=${ents}/>
      ${cond ? (f.else
        ? html`<${Branch} legend=${t('rule_else')} rows=${f.else} set=${rows => put({ else: rows })} ents=${ents} remove=${() => put({ else: null })}/>`
        : html`<div class="row tight"><button class="b" onClick=${() => put({ else: [{ verb: { On: 'Off', Off: 'On', Toggle: 'Toggle' }[f.then[0].verb] || 'On', ents: [] }] })}>${t('au_addElse')}</button></div>`) : null}
      ${text ? html`<p class="sentence" role="status"><b>${t('sm_sentence')}</b> ${text}.</p>` : null}
      ${errs.map(e => html`<p class="q warn" role="status">⚠ ${t(e)}</p>`)}
      ${err ? html`<div class="msg bad" role="alert">${err}</div>` : null}
    </div>
  </${Modal}>`;
}
