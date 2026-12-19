// oracle-calendar.js - dates d'Oracle : lecture, calendrier, intervalles et calculs.
//
// Une date est un texte ISO 'AAAA-MM-JJ' (ou 'AAAA-MM-JJ HH:MM:SS' si l'heure n'est pas minuit) ;
// on la calcule en [jours, secondes], en arithmétique entière. + - * / sont ici parce que
// leur sens dépend d'eux : date + jours, date - date, intervalle * nombre, ou deux nombres.

import { idiv, pad0, num, addDecimal, decimals, decimal, numeral, snap, mod, intArg } from "./oracle-values.js";

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})(?: (\d{2}):(\d{2}):(\d{2}))?$/;

// Texte SQL ISO d'un littéral TIMESTAMP '…' ('AAAA-MM-JJ HH:MI:SS', fraction de seconde
// retirée, minuit réduit à la date), null s'il ne se lit pas.
export function timestampLiteral(quoted) {
  const m = /^'(\d{4})-(\d{1,2})-(\d{1,2})(?:\s+(\d{1,2}):(\d{1,2})(?::(\d{1,2})(?:\.\d+)?)?)?'$/.exec(quoted.trim());
  if (!m) return null;
  const p = (x) => String(Number(x ?? 0)).padStart(2, "0");
  const day = `${m[1]}-${p(m[2])}-${p(m[3])}`;
  const time = `${p(m[4])}:${p(m[5])}:${p(m[6])}`;
  return `'${time === "00:00:00" ? day : `${day} ${time}`}'`;
}
export const ERR_YEAR = "ORA-01841: (full) year must be between -4713 and +9999, and not be 0";
const leap = (y) => y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
export const monthLen = (y, m) => [31, leap(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];

export function daysFromCivil(y, m, d) {
  y -= m <= 2 ? 1 : 0;
  const era = idiv(y, 400);
  const yoe = y - era * 400;
  const doy = idiv(153 * (m > 2 ? m - 3 : m + 9) + 2, 5) + d - 1;
  const doe = yoe * 365 + idiv(yoe, 4) - idiv(yoe, 100) + doy;
  return era * 146097 + doe - 719468;
}

export function civilFromDays(z) {
  z += 719468;
  const era = idiv(z, 146097);
  const doe = z - era * 146097;
  const yoe = idiv(doe - idiv(doe, 1460) + idiv(doe, 36524) - idiv(doe, 146096), 365);
  const doy = doe - (365 * yoe + idiv(yoe, 4) - idiv(yoe, 100));
  const mp = idiv(5 * doy + 2, 153);
  const d = doy - idiv(153 * mp + 2, 5) + 1;
  const m = mp < 10 ? mp + 3 : mp - 9;
  return [yoe + era * 400 + (m <= 2 ? 1 : 0), m, d];
}

// [jours, secondes] si v est une date ISO valide (texte), sinon null.
export function asDate(v) {
  if (typeof v !== "string") return null;
  const m = DATE_RE.exec(v);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1).map((x) => (x === undefined ? 0 : Number(x)));
  if (!(y >= 1 && mo >= 1 && mo <= 12 && d >= 1 && d <= monthLen(y, mo) && h <= 23 && mi <= 59 && s <= 59)) {
    return null;
  }
  return [daysFromCivil(y, mo, d), h * 3600 + mi * 60 + s];
}

export function makeDate(days, secs) {
  const [y, m, d] = civilFromDays(days);
  if (y < 1 || y > 9999) throw ERR_YEAR;
  const day = `${pad0(y, 4)}-${pad0(m, 2)}-${pad0(d, 2)}`;
  if (secs === 0) return day;
  const h = idiv(secs, 3600), r = secs - h * 3600;
  return `${day} ${pad0(h, 2)}:${pad0(idiv(r, 60), 2)}:${pad0(r % 60, 2)}`;
}

export function parts(dt) {
  const [days, secs] = dt;
  const [y, m, d] = civilFromDays(days);
  return [y, m, d, idiv(secs, 3600), idiv(secs % 3600, 60), secs % 60];
}

function requireDate(v) {
  const dt = asDate(v);
  if (dt === null) throw "ORA-00932: inconsistent datatypes: expected DATE got NUMBER";
  return dt;
}

function shift(dt, days) {
  const total = dt[0] * 86400 + dt[1] + Math.floor(days * 86400 + 0.5);
  const d = idiv(total, 86400);
  return makeDate(d, total - d * 86400);
}

// Intervalle d'années et de mois (INTERVAL '1' MONTH) : valeur marquée, lue par ORA_ADD et ORA_SUB.
const YM = "\u0001YM";
export function oraYm(n) {
  return n === null ? null : `${YM}${n}`;
}
// NUMTOYMINTERVAL(n, 'MONTH' | 'YEAR') et NUMTODSINTERVAL(n, 'DAY' | 'HOUR' | 'MINUTE' | 'SECOND'),
// ajoutés à une date : nombre de mois marqué, nombre de jours.
function unitOf(unit, factors, name) {
  const factor = factors[String(unit).trim().toUpperCase()];
  if (factor === undefined) {
    throw `ORA-01760: illegal argument for function - l'unité de ${name} est ` +
      `${Object.keys(factors).map((u) => `'${u}'`).join(", ")}, pas « ${unit} »`;
  }
  return factor;
}
const roundAway = (x) => Math.sign(x) * Math.round(Math.abs(x));   // -1.5 → -2
export function oraYmInterval(n, unit) {
  if (n === null || unit === null) return null;
  return oraYm(roundAway(num(n) * unitOf(unit, { MONTH: 1, YEAR: 12 }, "NUMTOYMINTERVAL")));
}
export function oraDsInterval(n, unit) {
  if (n === null || unit === null) return null;
  return num(n) * unitOf(unit, { DAY: 86400, HOUR: 3600, MINUTE: 60, SECOND: 1 }, "NUMTODSINTERVAL") / 86400;
}
const ymOf = (v) => (typeof v === "string" && v.startsWith(YM) ? Number(v.slice(YM.length)) : null);

// Date + n mois d'un intervalle : le même jour du mois d'arrivée, qui doit exister (ORA-01839).
function plusMonths(dt, n) {
  const [y, mo, d] = parts(dt);
  const total = y * 12 + mo - 1 + n;
  const ny = idiv(total, 12), nm = total - idiv(total, 12) * 12 + 1;
  if (ny < 1 || ny > 9999) throw ERR_YEAR;
  if (d > monthLen(ny, nm)) {
    throw "ORA-01839: date not valid for month specified - ajouter un INTERVAL de mois garde le jour : il " +
      `n'existe pas en ${String(nm).padStart(2, "0")}/${ny}. ADD_MONTHS, lui, ramène au dernier jour du mois.`;
  }
  return makeDate(daysFromCivil(ny, nm, d), dt[1]);
}

export function oraAdd(a, b) {
  if (a === null || b === null) return null;
  const ya = ymOf(a), yb = ymOf(b);
  if (ya !== null || yb !== null) {
    const dt = asDate(ya !== null ? b : a);
    if (dt === null) throw "Intervalle d'années ou de mois ajouté à autre chose qu'une date : la page ne le simule pas";
    return plusMonths(dt, ya ?? yb);
  }
  const da = asDate(a), db = asDate(b);
  if (da !== null && db !== null) throw "ORA-00975: date + date not allowed";
  if (da !== null) return shift(da, num(b));
  if (db !== null) return shift(db, num(a));
  return addDecimal(num(a), num(b));
}

export function oraSub(a, b) {
  if (a === null || b === null) return null;
  if (ymOf(b) !== null && asDate(a) !== null) return plusMonths(asDate(a), -ymOf(b));
  if (ymOf(a) !== null || ymOf(b) !== null) throw "Intervalle d'années ou de mois : la page ne simule que date ± intervalle";
  const da = asDate(a), db = asDate(b);
  if (da !== null && db !== null) return ((da[0] * 86400 + da[1]) - (db[0] * 86400 + db[1])) / 86400;
  if (da !== null) return shift(da, -num(b));
  if (db !== null) throw "ORA-00932: inconsistent datatypes: expected NUMBER got DATE";
  return addDecimal(num(a), -num(b));
}
// Intervalle multiplié ou divisé : nombre entier de mois, tronqué vers zéro.
const wholeMonths = (x) => oraYm(Math.trunc(snap(x)));

export function oraMul(a, b) {
  if (a === null || b === null) return null;
  const months = ymOf(a) ?? ymOf(b);
  if (months !== null) return wholeMonths(months * num(ymOf(a) !== null ? b : a));
  if (asDate(a) !== null || asDate(b) !== null) {
    throw "ORA-00932: inconsistent datatypes: expected NUMBER got DATE";
  }
  const x = num(a), y = num(b);
  return numeral(decimal(x * y, decimals(x) + decimals(y)));
}

export function oraDiv(a, b) {
  if (a === null || b === null) return null;
  if (asDate(a) !== null || asDate(b) !== null) {
    throw "ORA-00932: inconsistent datatypes: expected NUMBER got DATE";
  }
  const months = ymOf(a);
  if (ymOf(b) !== null) {
    throw months === null ? "ORA-30081: invalid data type for datetime/interval arithmetic - un nombre ne se divise pas par un intervalle."
      : "ORA-00932: expression is of data type INTERVAL YEAR TO MONTH, which is incompatible with expected data type NUMBER - " +
        "un intervalle se divise par un nombre.";
  }
  const d = num(b);
  if (months !== null) {
    if (d === 0) throw "ORA-01884: divisor is equal to zero";
    return wholeMonths(months / d);
  }
  if (d === 0) throw "ORA-01476: divisor is equal to zero";
  return snap(num(a) / d);
}

export function now() {
  const n = new Date();
  return [daysFromCivil(n.getFullYear(), n.getMonth() + 1, n.getDate()),
    n.getHours() * 3600 + n.getMinutes() * 60 + n.getSeconds()];
}

export const oraSysdate = () => makeDate(...now());

// Semaine ISO (IW) : semaine du jeudi de la même semaine, du lundi au dimanche.
export function isoWeek(days) {
  const monday = mod(mod(days, 7) + 3, 7);          // 0 = lundi
  const thursday = days - monday + 3;
  const [ty] = civilFromDays(thursday);
  return idiv(thursday - daysFromCivil(ty, 1, 1), 7) + 1;
}

export function oraAddMonths(v, n) {
  if (v === null || n === null) return null;
  const dt = requireDate(v);
  const [y, mo, d] = parts(dt);
  const total = y * 12 + mo - 1 + intArg(n);
  const ny = idiv(total, 12), nm = total - idiv(total, 12) * 12 + 1;
  if (ny < 1 || ny > 9999) throw ERR_YEAR;
  const last = monthLen(ny, nm);
  const nd = d === monthLen(y, mo) ? last : Math.min(d, last);
  return makeDate(daysFromCivil(ny, nm, nd), dt[1]);
}

export function oraMonthsBetween(a, b) {
  if (a === null || b === null) return null;
  const da = requireDate(a), db = requireDate(b);
  const [y1, m1, d1] = parts(da);
  const [y2, m2, d2] = parts(db);
  const months = (y1 - y2) * 12 + (m1 - m2);
  if (d1 === d2 || (d1 === monthLen(y1, m1) && d2 === monthLen(y2, m2))) return months;
  return months + ((d1 - d2) * 86400 + (da[1] - db[1])) / 2678400;
}

export function oraLastDay(v) {
  if (v === null) return null;
  const dt = requireDate(v);
  const [y, mo] = parts(dt);
  return makeDate(daysFromCivil(y, mo, monthLen(y, mo)), dt[1]);
}

// Opérande comparé à un nombre : Oracle convertit un texte en nombre, ce qui échoue pour
// une heure « HH:MM » (SQLite classerait tout texte après les nombres).
export function oraAsNum(v) {
  if (v === null || typeof v === "number") return v;
  if (asDate(v) !== null) {
    throw "ORA-00932: inconsistent datatypes: expected DATE got NUMBER - une date ou une heure ne se compare " +
      "pas à un nombre : utilisez TO_DATE('18', 'HH24') par exemple";
  }
  try {
    return num(v);
  } catch (e) {
    throw `${e} - « ${v} » est un texte, pas un nombre : comparez-le à un texte, entre apostrophes`;
  }
}

export function hourOnly(v) {
  const dt = asDate(v);
  if (dt === null || dt[1] === 0) return v;
  const [y, m, d] = parts(dt), [nowY, nowM] = parts(now());
  return y === nowY && m === nowM && d === 1 ? v.slice(11, v.endsWith(":00") ? 16 : 19) : v;
}

export function oraExtract(field, v) {
  if (v === null) return null;
  const dt = asDate(v);
  if (dt === null || !["YEAR", "MONTH", "DAY"].includes(field)) {
    throw "ORA-30076: invalid extract field for extract source";
  }
  const [y, mo, d] = parts(dt);
  return { YEAR: y, MONTH: mo, DAY: d }[field];
}
