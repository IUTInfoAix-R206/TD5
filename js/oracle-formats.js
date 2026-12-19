// oracle-formats.js - dates et nombres ↔ texte : TO_CHAR, TO_DATE, TRUNC et ROUND d'une date,
// conversions implicites au format par défaut (DD-MON-RR).

import {
  daysFromCivil, parts, isoWeek, asDate, ERR_YEAR, monthLen, civilFromDays, makeDate, now,
} from "./oracle-calendar.js";
import {
  idiv, numText, mod, pad0, plain, roundDigits, num, nonEmpty, NULL_GIVEN, isGivenNull, intArg, NUM_RE,
} from "./oracle-values.js";

const MONTHS = ["JANUARY", "FEBRUARY", "MARCH", "APRIL", "MAY", "JUNE", "JULY", "AUGUST",
  "SEPTEMBER", "OCTOBER", "NOVEMBER", "DECEMBER"];
const DAYS = ["SUNDAY", "MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY"];
// Langues de NLS_DATE_LANGUAGE simulées (troisième argument de TO_CHAR et TO_DATE) : noms,
// abréviations et largeur des noms complets (rembourrés hors FM), relevés sous Oracle 23ai.
const LANGUAGES = {
  EN: { months: MONTHS, mons: MONTHS.map((m) => m.slice(0, 3)), days: DAYS, dys: DAYS.map((d) => d.slice(0, 3)),
    month: 9, mon: 3, day: 9 },
  FR: { months: ["JANVIER", "FÉVRIER", "MARS", "AVRIL", "MAI", "JUIN", "JUILLET", "AOÛT", "SEPTEMBRE", "OCTOBRE",
    "NOVEMBRE", "DÉCEMBRE"],
  mons: ["JANV.", "FÉVR.", "MARS", "AVR.", "MAI", "JUIN", "JUIL.", "AOÛT", "SEPT.", "OCT.", "NOV.", "DÉC."],
  days: ["DIMANCHE", "LUNDI", "MARDI", "MERCREDI", "JEUDI", "VENDREDI", "SAMEDI"],
  dys: ["DIM.", "LUN.", "MAR.", "MER.", "JEU.", "VEN.", "SAM."], month: 9, mon: 5, day: 8 },
};
function language(nls) {
  if (nls === null || nls === undefined) return LANGUAGES.EN;
  const m = /^\s*NLS_DATE_LANGUAGE\s*=\s*([A-Za-z_]+)\s*$/i.exec(text(nls));
  if (!m) throw "ORA-12702: invalid NLS parameter string used in SQL function";
  const name = m[1].toUpperCase();
  if (name === "AMERICAN" || name === "ENGLISH") return LANGUAGES.EN;
  if (name === "FRENCH") return LANGUAGES.FR;
  throw `NLS_DATE_LANGUAGE=${name} : la page ne simule que AMERICAN, ENGLISH et FRENCH`;
}

// Nombre en toutes lettres (anglais, comme Oracle pour SP quelle que soit la langue).
const ONES = ["ZERO", "ONE", "TWO", "THREE", "FOUR", "FIVE", "SIX", "SEVEN", "EIGHT", "NINE", "TEN", "ELEVEN",
  "TWELVE", "THIRTEEN", "FOURTEEN", "FIFTEEN", "SIXTEEN", "SEVENTEEN", "EIGHTEEN", "NINETEEN"];
const TENS = ["", "", "TWENTY", "THIRTY", "FORTY", "FIFTY", "SIXTY", "SEVENTY", "EIGHTY", "NINETY"];
function spell(n) {
  if (n < 20) return ONES[n];
  if (n < 100) return TENS[idiv(n, 10)] + (n % 10 ? "-" + ONES[n % 10] : "");
  for (const [size, word] of [[1e9, "BILLION"], [1e6, "MILLION"], [1000, "THOUSAND"], [100, "HUNDRED"]]) {
    if (n >= size) return `${spell(idiv(n, size))} ${word}` + (n % size ? " " + spell(n % size) : "");
  }
  return String(n);
}
const ORDINALS = { ONE: "FIRST", TWO: "SECOND", THREE: "THIRD", FIVE: "FIFTH", EIGHT: "EIGHTH", NINE: "NINTH",
  TWELVE: "TWELFTH" };
function spellOrdinal(n) {
  return spell(n).replace(/[A-Z]+$/, (w) => ORDINALS[w] ?? (w.endsWith("Y") ? w.slice(0, -1) + "IETH" : w + "TH"));
}
// Année en toutes lettres (YEAR) : par paires (Nineteen Eighty-Five), sauf 2000 à 2009, 1900…
function spellYear(y) {
  const hi = idiv(y, 100), lo = y % 100;
  return lo < 10 ? spell(y) : `${spell(hi)} ${spell(lo)}`;
}
function ordinalSuffix(n) {
  const t = n % 100;
  if (t >= 11 && t <= 13) return "TH";
  return ["TH", "ST", "ND", "RD"][n % 10] ?? "TH";
}
// Casse d'un élément (DD, Dd, dd) appliquée à des mots en majuscules : UPPER, Chaque Mot, lower.
function caseOf(model) {
  const letters = [...model].filter(isAlpha);
  if (letters[0] === letters[0].toLowerCase()) return "lower";
  return letters.length > 1 && letters[1] === letters[1].toUpperCase() ? "upper" : "title";
}
function cased(words, model) {
  const c = caseOf(model);
  if (c === "upper") return words;
  if (c === "lower") return words.toLowerCase();
  return words.toLowerCase().replace(/(^|[ -])(\p{L})/gu, (_, sep, ch) => sep + ch.toUpperCase());
}

const ROMAN = ["I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X", "XI", "XII"];

// Conversion implicite en texte. Une date avec heure suit le format par défaut d'Oracle (sans
// l'heure) ; une date seule reste en ISO, comme elle est affichée.
export function text(v) {
  if (typeof v === "string") return oraDateText(v);
  if (typeof v === "number") return numText(v);
  throw "ORA-00932: inconsistent datatypes";
}

const isDigit = (c) => c >= "0" && c <= "9";
const isAlpha = (c) => c.toLowerCase() !== c.toUpperCase();
const isAlnum = (c) => isDigit(c) || isAlpha(c);

// Modèles de format de date (TO_CHAR / TO_DATE / TRUNC)
const FMT_RE = new RegExp(
  '"[^"]*"|FM|FX|YEAR|YYYY|RRRR|YYY|YY|RR|Y|MONTH|MON|MM|RM|DDD|DD|DAY|DY|D|HH24|HH12|HH|MI|SS' +
  "|A\\.M\\.|P\\.M\\.|AM|PM|Q|J|IW|WW|W|SPTH|THSP|SP|TH|[\\x20\\x21\\x23-\\x2F\\x3A-\\x40\\x5B-\\x60\\x7B-\\x7E]+", "iy");

function fmtTokens(fmt) {
  const toks = [];
  let pos = 0;
  while (pos < fmt.length) {
    FMT_RE.lastIndex = pos;
    const m = FMT_RE.exec(fmt);
    if (!m) throw "ORA-01821: date format not recognized";
    toks.push(m[0]);
    pos = m.index + m[0].length;
  }
  return toks;
}

// Casse Oracle, d'après les lettres du modèle : 'Mon' → Apr, 'MON' → APR, 'mon' → apr.
function styled(word, model) {
  const letters = [...model].filter(isAlpha);
  if (letters[0] === letters[0].toLowerCase()) return word.toLowerCase();
  if (letters.length > 1 && letters[1] === letters[1].toUpperCase()) return word.toUpperCase();
  return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
}

function formatDate(dt, fmt, lang = LANGUAGES.EN) {
  const [y, mo, d, h, mi, s] = parts(dt);
  const wd = mod(mod(dt[0], 7) + 4, 7);
  const ddd = dt[0] - daysFromCivil(y, 1, 1) + 1;
  let fm = false;
  const out = [];
  let last = null;      // dernier élément numérique : { value, tok, at } (suffixes TH, SP)
  for (const tok of fmtTokens(fmt)) {
    const up = tok.toUpperCase();
    const n = (v, w) => (fm ? String(v) : pad0(v, w));
    const at = out.length;
    const numeric = { YYYY: y, RRRR: y, YYY: y % 1000, YY: y % 100, RR: y % 100, Y: y % 10, MM: mo, DDD: ddd, DD: d,
      D: wd + 1, HH: ((h + 11) % 12) + 1, HH12: ((h + 11) % 12) + 1, HH24: h, MI: mi, SS: s,
      Q: idiv(mo - 1, 3) + 1, J: dt[0] + 2440588, WW: idiv(ddd - 1, 7) + 1, W: idiv(d - 1, 7) + 1, IW: isoWeek(dt[0]) };
    if (["SP", "TH", "SPTH", "THSP"].includes(up)) {
      if (last === null) { out.push(tok); continue; }
      const { value, tok: model } = last;
      if (up === "TH") out[last.at] += caseOf(model) === "upper" ? ordinalSuffix(value) : ordinalSuffix(value).toLowerCase();
      else out[last.at] = cased(up === "SP" ? spell(value) : spellOrdinal(value), model);
      last = null;
      continue;
    }
    last = up in numeric ? { value: numeric[up], tok, at } : null;
    if (tok.startsWith('"')) out.push(tok.slice(1, -1));
    else if (up === "FM") fm = !fm;
    else if (up === "FX") { /* sans effet en sortie */ }
    else if (up === "YYYY" || up === "RRRR") out.push(n(y, 4));
    else if (up === "YYY") out.push(n(y % 1000, 3));
    else if (up === "YY" || up === "RR") out.push(n(y % 100, 2));
    else if (up === "Y") out.push(String(y % 10));
    else if (up === "YEAR") out.push(cased(spellYear(y), tok));
    else if (up === "MONTH") out.push(styled(fm ? lang.months[mo - 1] : lang.months[mo - 1].padEnd(lang.month), tok));
    else if (up === "MON") out.push(styled(fm ? lang.mons[mo - 1] : lang.mons[mo - 1].padEnd(lang.mon), tok));
    else if (up === "MM") out.push(n(mo, 2));
    else if (up === "RM") out.push(styled(fm ? ROMAN[mo - 1] : ROMAN[mo - 1].padEnd(4), tok));
    else if (up === "DDD") out.push(n(dt[0] - daysFromCivil(y, 1, 1) + 1, 3));
    else if (up === "DD") out.push(n(d, 2));
    else if (up === "DAY") out.push(styled(fm ? lang.days[wd] : lang.days[wd].padEnd(lang.day), tok));
    else if (up === "DY") out.push(styled(lang.dys[wd], tok));
    else if (up === "D") out.push(String(wd + 1));
    else if (up === "HH" || up === "HH12") out.push(n(((h + 11) % 12) + 1, 2));
    else if (up === "HH24") out.push(n(h, 2));
    else if (up === "MI") out.push(n(mi, 2));
    else if (up === "SS") out.push(n(s, 2));
    else if (up === "AM" || up === "PM") out.push(styled(h < 12 ? "AM" : "PM", tok));
    else if (up === "A.M." || up === "P.M.") out.push(styled(h < 12 ? "A.M." : "P.M.", tok));
    else if (up === "Q") out.push(String(idiv(mo - 1, 3) + 1));
    else if (up === "J") out.push(String(dt[0] + 2440588));
    else if (up === "WW" || up === "IW") out.push(n(numeric[up], 2));
    else if (up === "W") out.push(String(numeric.W));
    else out.push(tok.replace(/\|/g, ""));      // ponctuation, sans | (Oracle l'omet)
  }
  return out.join("");
}

const NUMFMT_ERR = "ORA-01481: invalid number format model";

// TO_CHAR(nombre, format) : éléments 9 0 , . G D $ B S MI PR FM EEEE.
function formatNumber(x, fmt) {
  let f = fmt.toUpperCase();
  const fm = f.startsWith("FM");
  if (fm) f = f.slice(2);
  let blankZero = false, dollar = false, leadS = false;
  while (f && ["B", "$", "S"].includes(f[0])) {
    blankZero = blankZero || f[0] === "B"; dollar = dollar || f[0] === "$"; leadS = leadS || f[0] === "S";
    f = f.slice(1);
  }
  const eeee = f.endsWith("EEEE");
  if (eeee) f = f.slice(0, -4);
  const mi = f.endsWith("MI"), pr = f.endsWith("PR");
  if (mi || pr) f = f.slice(0, -2);
  const trailS = !leadS && f.endsWith("S");
  if (trailS) f = f.slice(0, -1);
  const body = f.replace(/G/g, ",").replace(/D/g, ".");
  if (!body || [...body].some((c) => !"90,.".includes(c)) || body.split(".").length > 2) throw NUMFMT_ERR;
  const [intFmt, fracFmt] = body.includes(".") ? body.split(".") : [body, null];
  if (fracFmt !== null && fracFmt.includes(",")) throw NUMFMT_ERR;
  const nfrac = fracFmt !== null ? fracFmt.length : 0;
  const width = body.length + (dollar ? 1 : 0) + (pr ? 2 : 1) + (eeee ? 5 : 0);
  let [sign, ip, fp] = plain(x);
  const neg = sign === "-";
  // FM : supprime les zéros finaux des positions 9.
  const trim = (frac) => {
    while (fm && frac && frac[frac.length - 1] === "0" && fracFmt[frac.length - 1] === "9") frac = frac.slice(0, -1);
    return frac;
  };
  let out;
  if (eeee) {
    const slots = intFmt.replace(/,/g, "");
    if (slots.length !== 1) throw NUMFMT_ERR;
    const sig = (ip + fp).replace(/^0+/, "");
    let mant, frac, exp;
    if (!sig) {
      mant = "0"; frac = "0".repeat(nfrac); exp = 0;
    } else {
      exp = ip !== "0" ? ip.length - 1 : -(fp.length - fp.replace(/^0+/, "").length + 1);
      let [rIp] = roundDigits(sig.slice(0, 1 + nfrac).padEnd(1 + nfrac, "0"), sig.slice(1 + nfrac), 0);
      if (rIp.length > 1 + nfrac) { rIp = rIp.slice(0, 1 + nfrac); exp += 1; }
      rIp = rIp.padStart(1 + nfrac, "0");
      mant = rIp[0]; frac = rIp.slice(1);
    }
    frac = trim(frac);
    const lead = (mant !== "0" || slots === "0" || fm) ? mant : " ";
    out = (fm ? "" : " ") + lead + (fracFmt !== null ? "." + frac : "");
    out += "E" + (exp >= 0 ? "+" : "-") + String(Math.abs(exp)).padStart(2, "0");
  } else {
    [ip, fp] = roundDigits(ip, fp, nfrac);
    if (blankZero && ip === "0" && /^0*$/.test(fp)) return fm ? "" : " ".repeat(width);
    const digits = ip === "0" ? "" : ip;
    const slotPos = [...intFmt].map((c, i) => ("90".includes(c) ? i : -1)).filter((i) => i >= 0);
    if (digits.length > slotPos.length) return "#".repeat(width);
    const firstZero = intFmt.indexOf("0");
    const chars = [...intFmt];
    [...slotPos].reverse().forEach((pos, nFromRight) => {
      if (nFromRight < digits.length) chars[pos] = digits[digits.length - 1 - nFromRight];
      else chars[pos] = (firstZero >= 0 && firstZero <= pos) ? "0" : " ";
    });
    const frac = fracFmt !== null ? trim(fp) : "";
    const shown = slotPos.some((p) => chars[p] !== " ");
    if (slotPos.length && !shown && (nfrac === 0 || (fm && frac === ""))) chars[slotPos[slotPos.length - 1]] = "0";
    [...intFmt].forEach((c, i) => {
      if (c === ",") chars[i] = slotPos.some((p) => p < i && chars[p] !== " ") ? "," : " ";
    });
    out = chars.join("") + (fracFmt !== null ? "." + frac : "");
  }
  const insertFirst = (s, ins) => {
    const stripped = s.replace(/^ +/, "");
    return s.slice(0, s.length - stripped.length) + ins + stripped;
  };
  if (dollar) out = insertFirst(out, "$");
  if (leadS) out = insertFirst(out, neg ? "-" : "+");
  else if (trailS) out += neg ? "-" : "+";
  else if (mi) out += neg ? "-" : " ";
  else if (pr) out = neg ? insertFirst(out, "<") + ">" : " " + out + " ";
  else out = insertFirst(out, neg ? "-" : " ");
  return fm ? out.replace(/^ +| +$/g, "") : out;
}
export function oraCastDay(v, size, unit) {
  const day = oraToChar(v, null);
  if (day !== null && day.length > size) {
    throw (unit >= 2 ? "ORA-25137: Data value out of range" : "ORA-01801: date format is too long for internal buffer") + " - CAST : la date convertie en texte " +
      "(DD-MON-RR) ne tient pas dans la taille demandée ; agrandissez le type.";
  }
  return day;
}

export function oraToChar(v, fmt, nls = null) {
  if (v === null || fmt === NULL_GIVEN) return null;
  // Format '' : NULL pour une date, un nombre n'y tient pas (relevé sous Oracle 23ai).
  if (fmt === "") return asDate(v) !== null || num(v) === null ? null : "#";
  const dt = asDate(v);
  if (dt !== null) return nonEmpty(formatDate(dt, fmt === null ? "DD-MON-RR" : text(fmt), language(nls)));
  if (nls !== null) throw "TO_CHAR d'un nombre avec un paramètre NLS : la page ne le simule pas";
  if (fmt === null) return typeof v === "string" ? nonEmpty(v) : numText(v);
  return nonEmpty(formatNumber(num(v), text(fmt)));
}

// TO_CHAR / TO_DATE à trois arguments (… , 'NLS_DATE_LANGUAGE=FRENCH') : sql.js fixe l'arité.
export function oraToCharNls(v, fmt, nls) {
  return oraToChar(v, fmt, nls);
}
export function oraToDateNls(v, fmt, nls) {
  return oraToDate(v, fmt, nls);
}

export function oraToDate(v, fmt, nls = null) {
  if (v === null || isGivenNull(fmt)) return null;
  const lang = language(nls);
  const s = typeof v === "string" ? v : text(v);   // un texte se lit tel quel
  fmt = fmt === null ? "DD-MON-RR" : text(fmt);
  const [nowY, nowM] = parts(now());
  let y = null, mo = null, d = 1, h = 0, mi = 0, sec = 0, pm = null;
  let pos = 0;
  const n = s.length;

  const readNum = (width) => {
    while (pos < n && s[pos] === " ") pos++;
    const start = pos;
    while (pos < n && pos - start < width && isDigit(s[pos])) pos++;
    if (pos === start) {
      throw pos >= n ? "ORA-01840: input value not long enough for date format"
        : "ORA-01858: a non-numeric character was found where a numeric was expected";
    }
    return [Number(s.slice(start, pos)), pos - start];
  };
  const readWord = () => {
    while (pos < n && s[pos] === " ") pos++;
    const start = pos;
    while (pos < n && isAlpha(s[pos])) pos++;
    return s.slice(start, pos).toUpperCase();
  };

  // Séparateur du format absent du texte : Oracle le tolère si l'élément suivant se lit
  // (« 15JAN24 »), sinon il refuse par ORA-01861 (« 2024-01-15 » lu en DD-MON-RR).
  let missed = false;
  let named = false;    // MM lu comme un nom de mois : un jour invalide y donne ORA-01858
  const element = (tok, up) => {
    if (up === "YYYY" || up === "RRRR") {
      [y] = readNum(4);
    } else if (up === "YY" || up === "RR") {
      const [v2, width] = readNum(up === "RR" ? 4 : 2);
      const century = idiv(nowY, 100) * 100;
      if (width > 2) y = v2;
      else if (up === "YY") y = century + v2;
      else if (v2 < 50) y = century + v2 + (nowY % 100 >= 50 ? 100 : 0);
      else y = century + v2 - (nowY % 100 < 50 ? 100 : 0);
    } else if (up === "YYY" || up === "Y") {
      const [v2] = readNum(up.length);
      const p = 10 ** up.length;
      y = idiv(nowY, p) * p + v2;
    } else if (up === "MM" && pos < n && isAlpha(s[pos])) {
      named = true;
      try {
        mo = monthName("MON");                        // MM accepte JAN, JANUARY
      } catch (e) {
        throw String(e).startsWith("ORA-01843") ? "ORA-01858: a non-numeric character was found where a numeric was expected" : e;
      }
    } else if (up === "MM") {
      [mo] = readNum(2);
    } else if (up === "MON" || up === "MONTH") {
      mo = monthName(up);
    } else if (up === "DD") {
      [d] = readNum(2);
    } else if (up === "J") {
      const [j] = readNum(7);
      [y, mo, d] = civilFromDays(j - 2440588);
    } else {
      return false;
    }
    return true;
  };
  const monthName = (up) => {
    while (pos < n && s[pos] === " ") pos++;
    if (pos >= n) throw "ORA-01840: input value not long enough for date format";
    const w = readWord();
    const bare = (x) => x.replace(/\.$/, "");
    let i = lang.months.indexOf(w);
    if (i < 0) i = lang.mons.map(bare).indexOf(w);
    if (i < 0) throw "ORA-01843: not a valid month";
    if (pos < n && s[pos] === "." && lang.mons[i].endsWith(".") && lang.mons[i] !== w) pos++;
    return i + 1;
  };

  for (const tok of fmtTokens(fmt)) {
    const up = tok.toUpperCase();
    const wasMissed = missed;
    missed = false;
    if (!tok.startsWith('"') && isAlpha(up[0]) && !["FM", "FX"].includes(up)) {
      try {
        if (element(tok, up)) continue;
      } catch (e) {
        throw wasMissed && !String(e).startsWith("ORA-01840") ? "ORA-01861: literal does not match format string" : e;
      }
    }
    if (tok.startsWith('"')) {
      const lit = tok.slice(1, -1);
      if (s.slice(pos, pos + lit.length).toUpperCase() !== lit.toUpperCase()) {
        throw "ORA-01861: literal does not match format string";
      }
      pos += lit.length;
    } else if (up === "FM" || up === "FX") {
      /* sans effet */
    } else if (!isAlpha(up[0])) {
      const start = pos;
      while (pos < n && !isAlnum(s[pos])) pos++;
      missed = pos === start && pos < n;
    } else if (up === "DY" || up === "DAY") {
      const w = readWord();
      if (pos < n && s[pos] === "." && lang.dys.includes(w + ".")) pos++;
      if (!lang.days.includes(w) && !lang.dys.map((x) => x.replace(/\.$/, "")).includes(w)) {
        throw "ORA-01846: not a valid day of the week";
      }
    } else if (up === "HH" || up === "HH12") {
      [h] = readNum(2);
      if (h < 1 || h > 12) throw "ORA-01849: hour must be between 1 and 12";
      pm = pm || false;
    } else if (up === "HH24") {
      [h] = readNum(2);
      if (h > 23) throw "ORA-01850: hour must be between 0 and 23";
    } else if (up === "MI") {
      [mi] = readNum(2);
      if (mi > 59) throw "ORA-01851: minutes must be between 0 and 59";
    } else if (up === "SS") {
      [sec] = readNum(2);
      if (sec > 59) throw "ORA-01852: seconds must be between 0 and 59";
    } else if (["AM", "PM", "A.M.", "P.M."].includes(up)) {
      while (pos < n && s[pos] === " ") pos++;
      const w = s.slice(pos, pos + up.length).toUpperCase();
      if (!["AM", "PM", "A.M.", "P.M."].includes(w) || w.length !== up.length) {
        throw "ORA-01855: AM/A.M. or PM/P.M. required";
      }
      pm = w[0] === "P";
      pos += up.length;
    } else {
      throw `TO_DATE : l'élément de format ${tok} n'est pas simulé`;
    }
  }
  while (pos < n && s[pos] === " ") pos++;
  if (pos < n) throw "ORA-01830: date format picture ends before converting entire input string";
  if (pm !== null) h = (h % 12) + (pm ? 12 : 0);
  if (y === null) y = nowY;
  if (mo === null) mo = nowM;
  if (y < 1 || y > 9999) throw ERR_YEAR;
  if (mo < 1 || mo > 12) throw "ORA-01843: not a valid month";
  if (d < 1 || d > monthLen(y, mo)) {
    throw named ? "ORA-01858: a non-numeric character was found where a numeric was expected"
      : "ORA-01847: day of month must be between 1 and last day of month";
  }
  return makeDate(daysFromCivil(y, mo, d), h * 3600 + mi * 60 + sec);
}

export function oraTrunc(v, fmt) {
  if (v === null || isGivenNull(fmt)) return null;
  const dt = asDate(v);
  if (dt !== null) {
    const up = fmt === null ? "DD" : text(fmt).toUpperCase();
    const [y, mo, , h, mi] = parts(dt);
    if (["DD", "DDD", "J"].includes(up)) return makeDate(dt[0], 0);
    if (["MM", "MON", "MONTH", "RM"].includes(up)) return makeDate(daysFromCivil(y, mo, 1), 0);
    if (["YYYY", "SYYYY", "YEAR", "SYEAR", "YYY", "YY", "Y"].includes(up)) return makeDate(daysFromCivil(y, 1, 1), 0);
    if (up === "Q") return makeDate(daysFromCivil(y, idiv(mo - 1, 3) * 3 + 1, 1), 0);
    if (["DAY", "DY", "D"].includes(up)) return makeDate(dt[0] - mod(mod(dt[0], 7) + 4, 7), 0);
    if (["HH", "HH12", "HH24"].includes(up)) return makeDate(dt[0], h * 3600);
    if (up === "MI") return makeDate(dt[0], h * 3600 + mi * 60);
    throw "ORA-01821: date format not recognized";
  }
  const digits = fmt === null ? 0 : intArg(fmt);
  let [sign, ip, fp] = plain(num(v));
  if (digits >= 0) {
    fp = fp.slice(0, digits);
  } else {
    const keep = ip.length + digits;
    ip = keep > 0 ? ip.slice(0, keep) + "0".repeat(-digits) : "0";
    fp = "";
  }
  return Number(sign + ip + (fp ? "." + fp : ""));
}

// ROUND Oracle : arrondi décimal exact, demi vers l'infini ; date → jour le plus proche.
export function oraRound(v, n) {
  if (v === null || isGivenNull(n)) return null;
  const dt = asDate(v);
  if (dt !== null) {
    const up = n === null ? "DD" : text(n).toUpperCase();
    if (["DD", "DDD", "J"].includes(up)) return makeDate(dt[0] + (dt[1] >= 43200 ? 1 : 0), 0);
    throw "ROUND : seul l'arrondi d'une date au jour (DD) est simulé";
  }
  const digits = n === null ? 0 : intArg(n);
  let [sign, ip, fp] = plain(num(v));
  if (digits >= 0) {
    [ip, fp] = roundDigits(ip, fp, digits);
    fp = fp.replace(/0+$/, "");
  } else {
    const k = -digits;
    const padded = ip.padStart(k + 1, "0");
    const [head] = roundDigits(padded.slice(0, -k), padded.slice(-k), 0);
    ip = (head + "0".repeat(k)).replace(/^0+/, "") || "0";
    fp = "";
  }
  if (ip === "0" && !fp) return 0;
  return Number(sign + ip + (fp ? "." + fp : ""));
}

// CAST(x AS DATE) : une date reste elle-même, un texte suit le format par défaut.
export function oraCastDate(v) {
  if (v === null || asDate(v) !== null) return v;
  return oraToDate(v, null);
}

// Opérande comparé à une date : Oracle convertit un texte en date avec le format par
// défaut, ce qui échoue pour une heure « HH:MM » (SQLite comparerait deux textes).
export function oraAsDate(v) {
  if (v === null || asDate(v) !== null) return v;
  if (typeof v === "number") throw "ORA-00932: inconsistent datatypes: expected NUMBER got DATE";
  try {
    return oraToDate(v, null);
  } catch (e) {
    throw `${e} - « ${v} » est un texte, pas une date : comparez-le à un texte de même forme, ` +
      "ou convertissez-le avec TO_DATE(colonne, format)";
  }
}

// Texte littéral comparé à une colonne DATE (rewriteDateOperands) : converti avec le format par
// défaut, même s'il a la forme ISO sous laquelle SQLite range les dates ('2004-05-04' : ORA-01861).
export function oraTextDate(v) {
  if (v === null) return null;
  try {
    return oraToDate(v, null);
  } catch (e) {
    throw `${e} - « ${v} » est lu comme une date : Oracle le convertit avec le format par défaut DD-MON-RR ` +
      "('04-MAY-04') ; écrivez plutôt DATE 'AAAA-MM-JJ' ou TO_DATE('…', 'format')";
  }
}

// Texte rangé dans une colonne DATE (INSERT … VALUES, UPDATE … SET) : même conversion, message
// qui nomme la colonne.
export function oraTextDateIn(v, column) {
  if (v === null) return null;
  try {
    return oraToDate(v, null);
  } catch (e) {
    throw `${e} - la colonne ${column} est de type DATE : Oracle convertit « ${v} » avec le format par défaut ` +
      "DD-MON-RR ('04-MAY-04') ; écrivez plutôt DATE 'AAAA-MM-JJ' ou TO_DATE('…', 'format')";
  }
}

// Littéral texte qui ressemble à une heure, comparé à v : Oracle refuse si v est une date
// (type DATE), car le texte ne suit pas le format de date par défaut ; si v est un nombre,
// le texte est converti.
export function oraHourText(literal, v) {
  if (asDate(v) !== null) {
    throw `ORA-01843: not a valid month - « ${literal} » est un texte, alors que la colonne est de type DATE : ` +
      "comparez-la à TO_DATE('18', 'HH24') ou TO_DATE('18:00', 'HH24:MI') par exemple";
  }
  return typeof v === "number" && NUM_RE.test(literal.trim()) ? num(literal) : literal;
}

// Affichage d'une heure seule : TO_DATE sans jour donne le 1er du mois courant ; la page et
// les empreintes n'en gardent que « HH:MM », sinon le résultat attendu changerait chaque mois.
export function oraDateText(v) {
  if (typeof v === "number") return numText(v);   // 3, et non 3.0 (réel rendu à SQLite)
  const dt = asDate(v);
  return dt !== null && dt[1] !== 0 ? formatDate(dt, "DD-MON-RR") : v;
}

// x IN ('18:00', …) : refusé si x est une date, comme x = '18:00'.
export function oraNotDate(v, literal) {
  oraHourText(literal, v);
  return v;
}
