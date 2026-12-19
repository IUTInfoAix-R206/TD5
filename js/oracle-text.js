// oracle-text.js - fonctions de texte d'Oracle : ||, TRIM, LPAD, SUBSTR, INSTR, REGEXP_LIKE…

import { text } from "./oracle-formats.js";
import { nonEmpty, idiv, intArg, isGivenNull, numText } from "./oracle-values.js";

// Oracle ignore NULL dans une concaténation ('A' || NULL = 'A').
export function oraConcat(a, b) {
  if (a === null && b === null) return null;
  return nonEmpty((a === null ? "" : text(a)) + (b === null ? "" : text(b)));
}

// TRIM d'Oracle : un seul caractère retiré en tête, en queue ou des deux côtés ; NULL si un
// argument l'est ou si rien ne reste.
export function oraTrim(mode, set, s) {
  if (set === null || s === null) return null;
  const c = [...text(set)];   // caractères (points de code), pas unités UTF-16
  if (c.length !== 1) throw "ORA-30001: trim set should have only one character";
  const v = [...text(s)];
  let a = 0, b = v.length;
  if (mode !== "TRAILING") while (a < b && v[a] === c[0]) a++;
  if (mode !== "LEADING") while (b > a && v[b - 1] === c[0]) b--;
  return nonEmpty(v.slice(a, b).join(""));
}

// REPLACE, LTRIM et RTRIM d'Oracle : NULL si rien ne reste ('' est NULL sous Oracle ; ceux de
// SQLite rendent ''). REPLACE : motif NULL, texte rendu tel quel ; remplacement NULL, motif
// retiré. LTRIM, RTRIM : ensemble de caractères retirés (défaut : l'espace), NULL : NULL.
// Un texte est pris tel quel (une date lue comme texte est déjà convertie : TEXT_FIRST de
// rewriteDateOperands).
export function oraReplace(s, from, to) {
  if (s === null) return null;
  s = caseArg(s);
  if (from === null || from === "") return nonEmpty(s);
  return nonEmpty(s.split(caseArg(from)).join(to === null ? "" : caseArg(to)));
}

function trimSet(s, set, left) {
  if (s === null || set === null) return null;
  const c = new Set(caseArg(set)), v = [...caseArg(s)];
  let a = 0, b = v.length;
  if (left) while (a < b && c.has(v[a])) a++;
  else while (b > a && c.has(v[b - 1])) b--;
  return nonEmpty(v.slice(a, b).join(""));
}
export const oraLtrim = (s, set) => trimSet(s, set, true);
export const oraRtrim = (s, set) => trimSet(s, set, false);

function padText(s, n, padding, left) {
  if (s === null || n === null || padding === null) return null;
  s = text(s); n = intArg(n); padding = text(padding);
  if (n < 1 || padding === "") return null;
  if (s.length >= n) return s.slice(0, n);
  const fill = padding.repeat(idiv(n, padding.length) + 1).slice(0, n - s.length);
  return left ? fill + s : s + fill;
}

export const oraLpad = (s, n, p) => padText(s, n, p, true);
export const oraRpad = (s, n, p) => padText(s, n, p, false);

const ALNUM_RE = /[A-Za-z0-9À-ɏ]/;

export function oraInitcap(s) {
  if (s === null) return null;
  let out = "", prev = false;
  for (const ch of text(s)) {
    const cur = ALNUM_RE.test(ch);
    out += cur ? (prev ? ch.toLowerCase() : ch.toUpperCase()) : ch;
    prev = cur;
  }
  return nonEmpty(out);
}

// UPPER et LOWER d'Oracle : toutes les lettres, accentuées comprises (upper et lower de SQLite
// ne changent que l'ASCII). Lettre par lettre, sans changer la longueur ('ß' reste 'ß', comme
// UPPER d'Oracle ; NLS_UPPER, qui donne 'SS', n'est pas simulée). Un texte est pris tel quel,
// même s'il ressemble à une date (une colonne VARCHAR2 qui la contient ne doit pas changer) :
// une date n'est pas distinguable d'un texte sous SQLite, UPPER d'un DATE reste donc en ISO.
const sameLength = (ch, changed) => ([...changed].length === 1 ? changed : ch);
const caseArg = (v) => (typeof v === "string" ? v : text(v));

export function oraUpper(s) {
  if (s === null) return null;
  return nonEmpty([...caseArg(s)].map((ch) => sameLength(ch, ch.toUpperCase())).join(""));
}

export function oraLower(s) {
  if (s === null) return null;
  return nonEmpty([...caseArg(s)].map((ch) => sameLength(ch, ch.toLowerCase())).join(""));
}

// LENGTH d'Oracle : caractères du texte ; un nombre est d'abord écrit comme Oracle (5, .5), alors que
// SQLite écrit 5.0 ce que rend une fonction JavaScript.
export const oraLength = (v) => (v === null || v === "" ? null : [...caseArg(v)].length);

export function oraSubstr(s, p, length) {
  if (s === null || p === null || isGivenNull(length)) return null;
  s = text(s);
  p = intArg(p);
  const n = s.length;
  const start = p > 0 ? p - 1 : (p < 0 ? n + p : 0);
  if (start < 0 || start >= n) return null;
  let r;
  if (length === null) {
    r = s.slice(start);
  } else {
    const ln = intArg(length);
    if (ln < 1) return null;
    r = s.slice(start, start + ln);
  }
  return r || null;
}

// REGEXP_LIKE : le motif d'Oracle (POSIX étendu, plus \d \w \s) est réécrit dans le
// sous-ensemble commun aux moteurs de Python et de JavaScript.
const RX_LETTER = "A-Za-zÀ-ÖØ-öø-ɏ";
const RX_CLASSES = new Map(Object.entries({
  alpha: RX_LETTER, digit: "0-9", alnum: "0-9" + RX_LETTER,
  upper: "A-ZÀ-ÖØ-Þ", lower: "a-zß-öø-ÿ", space: " \\t\\n\\r\\f\\v", blank: " \\t",
  punct: "!-\\/:-@\\[-`{-~", xdigit: "0-9A-Fa-f",
}));
const RX_PERL = { d: "0-9", w: "0-9_" + RX_LETTER, s: " \\t\\n\\r\\f\\v" };
const RX_CLASS = /\[:([^:\]]*):\]/y;
const RX_QUANT = /\{([0-9]+)(,([0-9]*))?\}/y;
const RX_SPECIAL = "!\"#$%&'()*+,-./:;<=>?@[\\]^`{|}~";

const rxLiteral = (ch) => (RX_SPECIAL.includes(ch) ? "\\" + ch : ch);
function rxAt(re, p, i) { re.lastIndex = i; return re.exec(p); }

// Expression entre crochets ouverte en p[i] : [texte réécrit, indice suivant].
function rxBracket(p, i) {
  let out = "[";
  i++;
  if (p[i] === "^") { out = "[^"; i++; }
  for (let first = true; ; first = false) {
    const ch = p[i];
    if (ch === undefined) throw "ORA-12726: unmatched bracket in regular expression";
    if (ch === "]" && !first) return [out + "]", i + 1];
    const m = rxAt(RX_CLASS, p, i);
    if (m) {
      if (!RX_CLASSES.has(m[1])) throw "ORA-12729: invalid character class in regular expression";
      out += RX_CLASSES.get(m[1]);
      i += m[0].length;
      continue;
    }
    const hi = p[i + 2];
    if (p[i + 1] === "-" && hi !== undefined && hi !== "]") {
      if (hi < ch) throw "ORA-12728: invalid range in regular expression";
      out += rxLiteral(ch) + "-" + rxLiteral(hi);
      i += 3;
      continue;
    }
    out += rxLiteral(ch);
    i++;
  }
}

function rxTranslate(p, dotAll, multiline, extended) {
  let out = "", i = 0, opened = 0, groups = 0, atom = false;
  while (i < p.length) {
    const ch = p[i];
    let quant = null;
    if ("*+?".includes(ch)) { quant = ch; i++; }
    else if (ch === "{") {
      const m = rxAt(RX_QUANT, p, i);
      if (m) {
        if (m[3] && Number(m[3]) < Number(m[1])) throw "ORA-12728: invalid range in regular expression";
        quant = m[0];
        i += quant.length;
      }
    }
    if (quant) {
      if (!atom) throw "REGEXP_LIKE : quantificateur sans élément à répéter (non simulé)";
      if (p[i] === "?") { quant += "?"; i++; }
      out += quant;
      atom = false;
      continue;
    }
    i++;
    atom = true;
    if (extended && " \t\n\r".includes(ch)) continue;
    if (ch === "[") {
      const [text, next] = rxBracket(p, i - 1);
      out += text;
      i = next;
    } else if (ch === "\\") {
      const nxt = p[i++];
      if (nxt !== undefined && "123456789".includes(nxt)) {
        if (Number(nxt) > groups) throw "ORA-12727: invalid back reference in regular expression";
        out += `(?:\\${nxt})`;
      } else if (nxt !== undefined && "dwsDWS".includes(nxt)) {
        const low = nxt.toLowerCase();
        out += (nxt === low ? "[" : "[^") + RX_PERL[low] + "]";
      } else out += rxLiteral(nxt ?? ch);
    } else if (ch === ".") out += dotAll ? "[\\s\\S]" : "[^\\n]";
    else if (ch === "^") { out += multiline ? "(?<![^\\n])" : "(?<![\\s\\S])"; atom = false; }
    else if (ch === "$") { out += multiline ? "(?![^\\n])" : "(?![\\s\\S])"; atom = false; }
    else if (ch === "(") { out += "("; opened++; groups++; atom = false; }
    else if (ch === ")") {
      if (!opened) throw "ORA-12725: unmatched parentheses in regular expression";
      out += ")";
      opened--;
    } else if (ch === "|") { out += "|"; atom = false; }
    else out += rxLiteral(ch);
  }
  if (opened) throw "ORA-12725: unmatched parentheses in regular expression";
  return out;
}

// 1 si une partie de s correspond au motif, 0 sinon (NULL si s ou le motif est NULL).
export function oraRegexpLike(s, pattern, options) {
  if (s === null || pattern === null) return null;
  let ignoreCase = false, dotAll = false, multiline = false, extended = false;
  for (const opt of options === null ? "" : text(options)) {
    if (opt === "i" || opt === "c") ignoreCase = opt === "i";
    else if (opt === "n") dotAll = true;
    else if (opt === "m") multiline = true;
    else if (opt === "x") extended = true;
    else throw "ORA-01760: illegal argument for function";
  }
  const source = rxTranslate(text(pattern), dotAll, multiline, extended);
  return new RegExp(source, ignoreCase ? "i" : "").test(text(s)) ? 1 : 0;
}

export function oraInstr(s, sub, pos, occ) {
  if (s === null || sub === null || pos === null || occ === null) return null;
  s = text(s); sub = text(sub); pos = intArg(pos); occ = intArg(occ);
  if (occ < 1) throw "ORA-01428: argument is out of range";
  if (pos === 0) return 0;
  if (pos > 0) {
    let idx = pos - 1;
    for (;;) {
      const f = s.indexOf(sub, idx);
      if (f < 0) return 0;
      occ--;
      if (occ === 0) return f + 1;
      idx = f + 1;
    }
  }
  let start = s.length + pos;
  while (start >= 0) {
    const f = s.lastIndexOf(sub, start);
    if (f < 0) return 0;
    occ--;
    if (occ === 0) return f + 1;
    start = f - 1;
  }
  return 0;
}

// CAST(v AS VARCHAR2(size)) : texte coupé à size octets (unit impair : caractères), sans couper un
// caractère ; nombre ou date trop longs : erreur (relevé sous Oracle 23ai). Une date, que SQLite
// range en texte ISO, est reconnue par son type : rewriteDateOperands (oracle-types.js) l'enveloppe
// dans ORA_CAST_DAY ; un texte '2026-01-15' est coupé comme un autre.
export function oraCastText(v, size, unit) {
  if (v === null) return null;
  const number = typeof v === "number";
  let used = 0, kept = "";
  for (const c of number ? numText(v) : v) {
    used += unit % 2 ? 1 : UTF8.encode(c).length;
    if (used > size) {
      if (!number) break;
      throw "ORA-25137: Data value out of range - CAST : le nombre converti en texte ne tient pas dans la " +
        "taille demandée ; agrandissez le type.";
    }
    kept += c;
  }
  return nonEmpty(kept);
}
const UTF8 = new TextEncoder();
