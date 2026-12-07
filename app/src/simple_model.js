// SPDX-License-Identifier: GPL-3.0-only
// The simple mode of the automations, the logic without the screen: the user only picks devices and
// says what happens ("when this button is pressed twice, if this lamp is on, turn these off, else turn
// these on"); the automation it makes is the same JSON as the advanced editor's (auto_gen.js), and a
// recognisable automation is read back into the choices (toSimple), anything else stays advanced.
//
// Zigbee and Tuya are treated the same way: a device that can be switched is an *entity* (a Zigbee
// device with `Power`, each switch of a Tuya device), a command, a state and a trigger come from the
// entity whatever its family.
//
// A form:
//   { name,
//     when: { dev, choice, attr, value, ent },        dev: 'zb|<addr>' | 'tuya|<name>'; choice: see whenChoices;
//                                                     attr/value: the press (a button); ent: the switch to watch
//     cond: null | { mode: 'all' | 'any', items: [{ ent, on }] },
//     then: [{ verb: 'On' | 'Off' | 'Toggle', ents: [entity id] }],
//     else: null | [same] }
import { zbAttrs, triggerAttrs, sorted, shown, zbSend, seenAttrs } from './rules_devices.js';
import { controlsFor, sendName } from './tuya_model.js';
import { PERIODIC } from './rules_guided_model.js';

const SEP = '|';
export const VERBS = ['On', 'Off', 'Toggle'];
const VERB_ARG = { On: 'true', Off: 'false', Toggle: 'toggle' };

// What a button sends when pressed once, twice, long: by model (eWeLink's SNZB-01 and SNZB-01P send an
// OnOff command: toggle, on, off, which Tasmota shows as `Power` 2, 1, 0), else read from what the
// device was seen sending (`Click` = single, double, long). The user can always teach it by pressing.
const BUTTON_MODELS = [{ model: /^SNZB-01/i, press: { once: ['Power', '2'], twice: ['Power', '1'], long: ['Power', '0'] } }];
const CLICK = { once: ['Click', 'single'], twice: ['Click', 'double'], long: ['Click', 'long'] };
export const PRESSES = ['once', 'twice', 'long'];

const knownModel = d => BUTTON_MODELS.find(b => b.model.test((d && d.model) || ''));

// A device that is pressed rather than switched: a known model, or nothing it reports says it has a
// state of its own (a `Power`) or measures something (a sensor). Judged on what the gateway keeps of it
// (`info`), which a message received later does not change.
export function isButton(d) {
  if (!d) return false;
  if (knownModel(d)) return true;
  const attrs = triggerAttrs(d.info);
  return !attrs.includes('Power') && !attrs.some(a => PERIODIC.has(a) && !/^Battery/.test(a));
}

// every device a rule can be about: [{ id, kind: 'zigbee'|'tuya', label, addr | dev, name }]
export function pickDevices(s) {
  const out = sorted(s.devices).map(d => ({ id: 'zb' + SEP + d.addr, kind: 'zigbee', label: shown(d), addr: d.addr, name: d.name || '' }));
  const tuya = s.tuya;
  if (tuya && tuya.state === 'running') {
    for (const name of Object.keys(tuya.nodes || {}).sort((a, b) => a.localeCompare(b))) out.push({ id: 'tuya' + SEP + name, kind: 'tuya', label: name, dev: name });
  }
  return out;
}

// what can be switched, and read as on or off: [{ id, kind, label, addr | dev, dp, to }]. A Tuya device
// whose name has a comma goes by its id (`to`, sendName), or is left out like in the command lists.
export function entities(s) {
  const out = [];
  for (const d of sorted(s.devices)) {
    if (!knownModel(d) && zbAttrs(d).includes('Power')) out.push({ id: 'zb' + SEP + d.addr, kind: 'zigbee', label: shown(d), addr: d.addr, name: d.name || '' });
  }
  const tuya = s.tuya;
  if (tuya && tuya.state === 'running') {
    for (const name of Object.keys(tuya.nodes || {}).sort((a, b) => a.localeCompare(b))) {
      const entry = tuya.conf && tuya.conf[name];
      const to = sendName(name, entry);
      if (!to) continue;
      const sw = controlsFor(tuya.nodes[name], entry).filter(c => c.kind === 'switch');
      for (const c of sw) out.push({ id: ['tuya', name, c.dp].join(SEP), kind: 'tuya', label: sw.length > 1 ? name + ' · ' + c.label : name, dev: name, dp: String(c.dp), to });
    }
  }
  return out;
}

// the switches of a device
export const entitiesOf = (dev, ents) => ents.filter(e => (dev.kind === 'zigbee' ? e.addr === dev.addr : e.dev === dev.dev));

// the command that makes an entity do `verb`
export const cmdFor = (e, verb) => (e.kind === 'zigbee' ? zbSend(e.addr, verb) : 'TuyaSend ' + e.to + ',' + e.dp + ',' + VERB_ARG[verb]);

// "is on" / "is off" as a state (a condition) and as a trigger (it turns on / off)
export const stateOf = (e, on) => (e.kind === 'zigbee'
  ? { src: 'zigbee', addr: e.addr, attr: 'Power', op: '=', value: on ? '1' : '0' }
  : { src: 'tuya', dev: e.dev, dp: e.dp, op: '=', value: on ? 'true' : 'false' });
const triggerOf = (e, on) => (e.kind === 'zigbee' ? { ...stateOf(e, on), name: e.name } : stateOf(e, on));

// The press a button sends for once, twice, long, from what is known of it: { once: [attr, value], ... };
// empty strings where nothing is known (the user then teaches it by pressing).
export function pressTable(d, s) {
  const known = knownModel(d);
  if (known) return known.press;
  const seen = (seenAttrs(s.devices, s.events, s.rules)[d.addr.toLowerCase()]) || new Set();
  if (zbAttrs(d).includes('Click') || seen.has('Click')) return CLICK;
  return { once: ['', ''], twice: ['', ''], long: ['', ''] };
}

// What can happen to a device, as the choices of "When": [{ id, kind: 'press'|'on'|'off'|'conn', press?, attr?, value? }]
// `learned`: { <id>: { attr, value } } what the user taught by pressing, over the table
export function whenChoices(dev, s, learned) {
  if (!dev) return [];
  const out = [];
  if (dev.kind === 'zigbee') {
    const d = (s.devices || {})[dev.addr];
    if (d && isButton(d)) {
      const table = pressTable(d, s);
      for (const p of PRESSES) {
        const id = 'press:' + p;
        const l = learned && learned[id];
        out.push({ id, kind: 'press', press: p, attr: l ? l.attr : table[p][0], value: l ? l.value : table[p][1] });
      }
    }
    if (d && !knownModel(d) && zbAttrs(d).includes('Power')) out.push({ id: 'on', kind: 'on' }, { id: 'off', kind: 'off' });
  } else if (entitiesOf(dev, entities(s)).length) {
    out.push({ id: 'on', kind: 'on' }, { id: 'off', kind: 'off' });
  }
  out.push({ id: 'conn', kind: 'conn' });
  return out;
}

export const blankForm = () => ({ name: '', when: { dev: '', choice: '', attr: '', value: '', ent: '' },
  cond: null, then: [{ verb: 'On', ents: [] }], else: null });

const byId = list => Object.fromEntries(list.map(x => [x.id, x]));

// The trigger of the "When" choices, or null while they are not complete
function whenTrigger(w, s, devs, ents) {
  const dev = devs[w.dev];
  if (!dev) return null;
  const c = String(w.choice || '');
  if (c.startsWith('press:')) {
    return dev.kind === 'zigbee' && w.attr && w.value !== '' ? { src: 'zigbee', addr: dev.addr, name: dev.name, attr: w.attr, op: '=', value: String(w.value) } : null;
  }
  if (c === 'conn') return dev.kind === 'zigbee' ? { src: 'zigbeeconn', addr: dev.addr, name: dev.name } : { src: 'tuyaconn', dev: dev.dev, on: true };
  if (c === 'on' || c === 'off') {
    const mine = entitiesOf(dev, Object.values(ents));
    const e = ents[w.ent] && mine.includes(ents[w.ent]) ? ents[w.ent] : mine[0];
    return e ? triggerOf(e, c === 'on') : null;
  }
  return null;
}

const rowCmds = (rows, ents) => (rows || []).flatMap(r => (r.ents || []).map(id => ents[id] && cmdFor(ents[id], r.verb)).filter(Boolean)).map(cmd => ({ cmd }));

// What is missing before the form can be saved: [text key]
export function problems(f, s) {
  const devs = byId(pickDevices(s));
  const ents = byId(entities(s));
  const errs = [];
  if (!devs[f.when.dev]) errs.push('sm_needDevice');
  else if (!f.when.choice) errs.push('sm_needWhat');
  else if (!whenTrigger(f.when, s, devs, ents)) errs.push(String(f.when.choice).startsWith('press:') ? 'sm_needPress' : 'sm_needWhat');
  if (f.cond && (!f.cond.items.length || f.cond.items.some(i => !ents[i.ent]))) errs.push('sm_needCond');
  if (!rowCmds(f.then, ents).length) errs.push('sm_needThen');
  if (f.cond && f.else && !rowCmds(f.else, ents).length) errs.push('sm_needElse');
  return errs;
}

// The automation (auto_gen.js) a form makes, keeping `base`'s id and switch. What is not complete
// becomes blank, so that the advanced editor can take over a half-filled form.
export function toAuto(f, s, base) {
  const devs = byId(pickDevices(s));
  const ents = byId(entities(s));
  const trig = whenTrigger(f.when, s, devs, ents) || { src: 'rule', pat: '' };
  const items = f.cond ? f.cond.items.map(i => (ents[i.ent] ? stateOf(ents[i.ent], i.on) : null)).filter(Boolean) : [];
  const cond = items.length ? { mode: f.cond.mode === 'any' ? 'any' : 'all', items } : null;
  const out = { ...(base || {}), name: f.name, when: [trig], cond, then: rowCmds(f.then, ents) };
  if (!out.then.length) out.then = [{ cmd: '' }];
  const els = cond && f.else ? rowCmds(f.else, ents) : [];
  if (els.length) out.else = els; else delete out.else;
  return out;
}

const ON = /^(1|true|on)$/i;
const OFF = /^(0|false|off)$/i;

// an automation's trigger as the "When" choices, or null when the simple mode cannot say it
function readWhen(t, s, devs, ents) {
  const w = (dev, choice, extra) => ({ dev, choice, attr: '', value: '', ent: '', ...extra });
  if (t.src === 'tuyaconn') return t.on && devs['tuya' + SEP + t.dev] ? w('tuya' + SEP + t.dev, 'conn') : null;
  if (t.src === 'zigbeeconn') return devs['zb' + SEP + t.addr] ? w('zb' + SEP + t.addr, 'conn') : null;
  if (t.src === 'tuya') {
    const e = ents[['tuya', t.dev, t.dp].join(SEP)];
    return e && t.op === '=' && (ON.test(t.value) || OFF.test(t.value)) ? w('tuya' + SEP + t.dev, ON.test(t.value) ? 'on' : 'off', { ent: e.id }) : null;
  }
  if (t.src === 'zigbee') {
    const dev = devs['zb' + SEP + t.addr];
    const d = (s.devices || {})[t.addr];
    if (!dev || !d || t.op !== '=' || t.value === '' || t.value == null) return null;
    const e = ents['zb' + SEP + t.addr];
    if (t.attr === 'Power' && e && (t.value === '0' || t.value === '1') && !isButton(d)) return w(dev.id, t.value === '1' ? 'on' : 'off', { ent: e.id });
    if (!isButton(d)) return null;
    const table = pressTable(d, s);
    const p = PRESSES.find(k => table[k][0] === t.attr && table[k][1] === String(t.value));
    return w(dev.id, 'press:' + (p || 'other'), { attr: t.attr, value: String(t.value) });
  }
  return null;
}

// a state of a condition as { ent, on }, or null
function readState(it, ents) {
  if (it.op !== '=') return null;
  const id = it.src === 'zigbee' ? it.attr === 'Power' ? 'zb' + SEP + it.addr : '' : it.src === 'tuya' ? ['tuya', it.dev, it.dp].join(SEP) : '';
  if (!ents[id]) return null;
  return ON.test(it.value) ? { ent: id, on: true } : OFF.test(it.value) ? { ent: id, on: false } : null;
}

// the steps of a branch as rows (one verb and its devices, neighbours with the same verb together), or null
function readRows(steps, ents) {
  const rows = [];
  for (const st of steps || []) {
    if (st.wait != null) return null;
    const cmd = String(st.cmd || '').trim();
    if (!cmd) continue;
    let m = /^ZbSend\s*\{"device":"(0x[0-9a-fA-F]{4})","send":\{"Power":"(On|Off|Toggle)"\}\}$/.exec(cmd);
    let e = null;
    let verb = null;
    if (m) { e = Object.values(ents).find(x => x.kind === 'zigbee' && x.addr.toLowerCase() === m[1].toLowerCase()); verb = m[2]; }
    else if ((m = /^TuyaSend\s+([^,]+),(\d+),(true|false|toggle)$/i.exec(cmd))) {
      e = Object.values(ents).find(x => x.kind === 'tuya' && x.to === m[1] && x.dp === m[2]);
      verb = { true: 'On', false: 'Off', toggle: 'Toggle' }[m[3].toLowerCase()];
    }
    if (!e) return null;
    const last = rows[rows.length - 1];
    if (last && last.verb === verb) last.ents.push(e.id); else rows.push({ verb, ents: [e.id] });
  }
  return rows;
}

// An automation as the form, or null when it says more than the simple mode can (several triggers,
// delays, other commands or comparisons, a device that is not there): the advanced editor keeps those.
export function toSimple(a, s) {
  if (!a || (a.when || []).length !== 1) return null;
  const devs = byId(pickDevices(s));
  const ents = byId(entities(s));
  const when = readWhen(a.when[0], s, devs, ents);
  if (!when) return null;
  let cond = null;
  if (a.cond) {
    const items = [];
    for (const it of a.cond.items || []) { const r = readState(it, ents); if (!r) return null; items.push(r); }
    if (!items.length) return null;
    cond = { mode: a.cond.mode === 'any' ? 'any' : 'all', items };
  }
  const then = readRows(a.then, ents);
  if (!then) return null;
  let els = null;
  if (a.else && a.else.length) {
    if (!cond) return null;
    els = readRows(a.else, ents);
    if (!els || !els.length) return null;
  }
  return { name: a.name || '', when, cond, then: then.length ? then : [{ verb: 'On', ents: [] }], else: els };
}

// The form in words, for the sentence and the tile name: { who, what: { choice, attr, value }, conds: [{ label, on }],
// then: [{ verb, names }], else: [...] | null }; the screen puts them in the user's language.
export function describeForm(f, s) {
  const devs = byId(pickDevices(s));
  const ents = byId(entities(s));
  const rows = list => (list || []).map(r => ({ verb: r.verb, names: (r.ents || []).filter(id => ents[id]).map(id => ents[id].label) })).filter(r => r.names.length);
  const dev = devs[f.when.dev];
  const e = ents[f.when.ent];
  return {
    who: dev ? (e && f.when.choice !== 'conn' && entitiesOf(dev, Object.values(ents)).length > 1 ? e.label : dev.label) : '',
    what: { choice: f.when.choice, attr: f.when.attr, value: f.when.value },
    conds: f.cond ? f.cond.items.filter(i => ents[i.ent]).map(i => ({ label: ents[i.ent].label, on: i.on })) : [],
    mode: f.cond ? f.cond.mode : 'all',
    then: rows(f.then),
    else: f.cond && f.else ? rows(f.else) : null
  };
}
