// text-sizes.js - Taille (en octets) du VARCHAR2 que TO_CHAR rend selon son format : type d'une colonne
// calculée de CREATE TABLE … AS SELECT ou d'une vue (columnType d'oracle-session.js). Tailles relevées
// sous Oracle 23ai (AL32UTF8, langue par défaut) ; null : format que la session ne sait pas mesurer.

const BYTES = (text) => new TextEncoder().encode(text).length;

// Élément d'un format de date → taille. Les noms de mois et de jours : 9 caractères de 4 octets.
const DATE_ELEMENTS = {
  SYYYY: 5, "Y,YYY": 5, YYYY: 4, RRRR: 4, IYYY: 4, YYY: 3, IYY: 3, YY: 2, RR: 2, IY: 2, Y: 1, I: 1, YEAR: 42, CC: 2,
  Q: 1, MONTH: 36, MON: 12, MM: 2, RM: 4, WW: 2, IW: 2, W: 1, DDD: 3, DD: 2, DAY: 36, DY: 12, D: 1, J: 7,
  HH24: 2, HH12: 2, HH: 2, MI: 2, SSSSS: 5, SS: 2, "A.M.": 4, "P.M.": 4, AM: 2, PM: 2, AD: 2, BC: 2,
  DL: 83, DS: 10, TS: 11, FM: 0, FX: 0,
};
const DATE_NAMES = Object.keys(DATE_ELEMENTS).sort((a, b) => b.length - a.length);
// Nombre écrit en lettres (suffixe SP).
const SPELLED = { DD: 12, MM: 6, YYYY: 42, DDD: 27 };

export function dateFormatSize(format) {
  const up = format.toUpperCase();
  let size = 0;
  for (let i = 0; i < format.length;) {
    if (format[i] === '"') {
      const close = format.indexOf('"', i + 1);
      if (close < 0) return null;
      size += BYTES(format.slice(i + 1, close));
      i = close + 1;
      continue;
    }
    const name = DATE_NAMES.find((n) => up.startsWith(n, i));
    if (!name) {
      if (!/[\s\-/,.;:]/.test(format[i])) return null;
      size++;
      i++;
      continue;
    }
    i += name.length;
    let part = DATE_ELEMENTS[name];
    if (up.startsWith("SP", i)) {
      if (!(name in SPELLED)) return null;
      part = SPELLED[name];
      i += 2;
    }
    if (up.startsWith("TH", i)) {
      if (["MONTH", "MON", "DAY", "DY", "YEAR"].includes(name)) return null;
      part += 2;
      i += 2;
    }
    size += part;
  }
  return size;
}

// Format d'un nombre : une place pour le signe, une par chiffre ou séparateur ; S et MI tiennent dans
// celle du signe ; symboles monétaires : 10 (L, U) ou 7 (C).
const NUMBER_ELEMENTS = { EEEE: 5, MI: 0, PR: 1, FM: 0, S: 0, B: 0, L: 10, U: 10, C: 7, V: 0, $: 1, 9: 1, 0: 1, ",": 1, ".": 1,
  G: 1, D: 1, X: 1 };
const NUMBER_NAMES = Object.keys(NUMBER_ELEMENTS).sort((a, b) => b.length - a.length);

export function numberFormatSize(format) {
  const up = format.toUpperCase();
  if (/^(FM)?RN$/.test(up)) return 15;
  if (/^TM9?$/.test(up)) return 64;
  let size = 1;
  for (let i = 0; i < up.length;) {
    const name = NUMBER_NAMES.find((n) => up.startsWith(n, i));
    if (!name) return null;
    size += NUMBER_ELEMENTS[name];
    i += name.length;
  }
  return size;
}
