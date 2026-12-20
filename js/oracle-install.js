// oracle-install.js - pose sur une base SQLite ce dont les requêtes traduites ont besoin.
//
// setupOracle(db), sur une base vide avant les données : fonctions ORA_… (ORACLE_FUNCTIONS),
// table DUAL, LIKE sensible à la casse. Les fonctions elles-mêmes sont dans les modules de valeurs
// (oracle-values.js, -calendar, -formats, -text) et les modules de règles ; ne restent ici que
// celles qui n'ont pas d'autre place (fenêtres, MEDIAN, gardes des sous-requêtes et des boucles).

import { oraBool, oraArgNum, oraArgDate } from "./oracle-arguments.js";
import {
  oraYm, oraYmInterval, oraDsInterval, oraAdd, oraSub, oraMul, oraDiv, oraAddMonths, oraMonthsBetween,
  oraLastDay, oraAsNum, oraExtract, oraSysdate,
} from "./oracle-calendar.js";
import { SINGLE_ROW_ERROR } from "./oracle-scalar.js";
import {
  oraCastDay, oraToChar, oraToCharNls, oraToDateNls, oraToDate, oraTrunc, oraRound, oraCastDate, oraAsDate,
  oraTextDate, oraTextDateIn, oraHourText, oraDateText, oraNotDate,
} from "./oracle-formats.js";
import { oraSeconds } from "./oracle-frames.js";
import { oraRecursiveCycle, oraSearchKey } from "./oracle-recursive.js";
import {
  oraConcat, oraTrim, oraReplace, oraLtrim, oraRtrim, oraLpad, oraRpad, oraInitcap, oraUpper, oraLower,
  oraSubstr, oraLength, oraRegexpLike, oraInstr, oraCastText,
} from "./oracle-text.js";
import { oraNumText, oraTextNum } from "./oracle-types.js";
import { oraSnap, oraNvl, oraNvl2, oraMod, oraToNumber, oraGiven, oraNumIn, MATH_FUNCTIONS } from "./oracle-values.js";

// ORA_LOOP(n) : 1, ou ORA-01436 si une requête hiérarchique sans NOCYCLE a rencontré une boucle.
export function oraLoop(n) {
  if (n > 0) {
    throw "ORA-01436: CONNECT BY loop in user data - une ligne est l'ancêtre d'elle-même : vérifiez de quel côté " +
      "est PRIOR dans CONNECT BY, ou ajoutez NOCYCLE pour arrêter le parcours à la boucle.";
  }
  return 1;
}

// ORA_SINGLE(n) : 1 si la sous-requête a au plus une ligne, ORA-01427 sinon.
export function oraSingle(n) {
  if (n > 1) throw SINGLE_ROW_ERROR;
  return 1;
}

// Table DUAL d'Oracle (une ligne, colonne DUMMY = 'X').
export const ORACLE_SETUP_SQL = "CREATE TABLE IF NOT EXISTS DUAL (DUMMY VARCHAR(1));\n" +
  "INSERT INTO DUAL (DUMMY) SELECT 'X' WHERE NOT EXISTS (SELECT * FROM DUAL);\n";

// Fenêtres que SQLite ne calcule pas (oracle-analytic.js) : json, tableau JSON des valeurs de
// la fenêtre (json_group_array). NULL ignoré ; résultat arrondi à 15 chiffres significatifs,
// comme le calcul décimal d'Oracle sur des sommes de décimaux (0,1 + 0,2 = 0,3).
const windowValues = (json) => JSON.parse(json).filter((v) => v !== null);
const significant = (x) => (x === null ? null : Number(x.toPrecision(15)));
export function oraWindowSumDistinct(json) {
  const values = [...new Set(windowValues(json).map(Number))];
  return values.length ? significant(values.reduce((a, b) => a + b, 0)) : null;
}
export function oraWindowAvgDistinct(json) {
  const values = [...new Set(windowValues(json).map(Number))];
  return values.length ? significant(values.reduce((a, b) => a + b, 0) / values.length) : null;
}
// n-ième valeur de la fenêtre (depuis la fin si back, sans les NULL si ignore), fallback sans elle.
export function oraWindowNth(json, n, back, ignore, fallback) {
  const values = ignore ? windowValues(json) : JSON.parse(json);
  if (!(n >= 1)) throw `ORA-01428: Argument ${n ?? "NULL"} is out of range. - le rang cherché part de 1.`;
  return (back ? values[values.length - n] : values[n - 1]) ?? (n > values.length ? fallback : null);
}
export function oraWindowMedian(json) {
  return median(windowValues(json));
}

// MEDIAN de nombres, ou de dates (texte ISO) : Oracle fait la moyenne des deux valeurs du milieu,
// à la seconde pour des dates. Autre texte : ORA-30495.
function median(raw) {
  if (!raw.length) return null;
  const dates = raw.every((v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}( \d{2}:\d{2}(:\d{2})?)?$/.test(v));
  if (!dates && raw.some((v) => typeof v !== "number")) {
    throw "ORA-30495: The argument should be of numeric or date/datetime type. - MEDIAN calcule la valeur " +
      "du milieu de nombres ou de dates, pas de textes.";
  }
  const values = (dates ? raw.map((v) => Date.parse(`${v.length > 10 ? v.replace(" ", "T") : v + "T00:00"}Z`) / 1000) : [...raw]).sort((a, b) => a - b);
  const mid = values.length >> 1;
  const value = values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
  if (!dates) return significant(value);
  return new Date(Math.floor(value) * 1000).toISOString().slice(0, 19).replace("T", " ").replace(" 00:00:00", "");
}

// FETCH FIRST p PERCENT ROWS : nombre de lignes gardées sur n (arrondi au-dessus).
export function oraPercent(p, n) {
  return p === null ? 0 : Math.max(0, Math.min(n, Math.ceil(Number((Number(p) * n / 100).toPrecision(12)))));
}

// Nom SQL → fonction. sql.js déduit l'arité de function.length : chaque fonction déclare ses paramètres.
export const ORACLE_FUNCTIONS = {
  ORA_SECONDS: oraSeconds, ORA_DS: (days) => days, ORA_YM: oraYm, ORA_YM_INTERVAL: oraYmInterval, ORA_DS_INTERVAL: oraDsInterval,
  ORA_BOOL: oraBool, ORA_ARG_NUM: oraArgNum, ORA_ARG_DATE: oraArgDate,
  ORA_PERCENT: oraPercent, ORA_RCYCLE: oraRecursiveCycle, ORA_SKEY: oraSearchKey,
  ORA_W_SUM_DISTINCT: oraWindowSumDistinct, ORA_W_AVG_DISTINCT: oraWindowAvgDistinct, ORA_W_MEDIAN: oraWindowMedian, ORA_W_NTH: oraWindowNth,
  ORA_ADD: oraAdd, ORA_SUB: oraSub, ORA_MUL: oraMul, ORA_SNAP: oraSnap, ORA_DIV: oraDiv, ORA_CONCAT: oraConcat,
  ORA_NVL: oraNvl, ORA_NVL2: oraNvl2, ORA_MOD: oraMod, ORA_LPAD: oraLpad,
  ORA_RPAD: oraRpad, ORA_INITCAP: oraInitcap, ORA_UPPER: oraUpper, ORA_LOWER: oraLower, ORA_SUBSTR: oraSubstr, ORA_LENGTH: oraLength,
  ORA_INSTR: oraInstr, ORA_TO_NUMBER: oraToNumber, ORA_TO_CHAR: oraToChar,
  ORA_TO_DATE: oraToDate, ORA_TO_CHAR_NLS: oraToCharNls, ORA_TO_DATE_NLS: oraToDateNls, ORA_ADD_MONTHS: oraAddMonths,
  ORA_MONTHS_BETWEEN: oraMonthsBetween, ORA_LAST_DAY: oraLastDay,
  ORA_TRUNC: oraTrunc, ORA_EXTRACT: oraExtract, ORA_TRIM: oraTrim, ORA_REPLACE: oraReplace, ORA_LTRIM: oraLtrim, ORA_RTRIM: oraRtrim, ORA_ROUND: oraRound, ORA_CAST_DATE: oraCastDate,
  ORA_AS_DATE: oraAsDate, ORA_TEXT_DATE: oraTextDate, ORA_TEXT_DATE_IN: oraTextDateIn, ORA_NUM_IN: oraNumIn, ORA_AS_NUM: oraAsNum, ORA_HOUR_TEXT: oraHourText,
  ORA_DATE_TEXT: oraDateText, ORA_NOT_DATE: oraNotDate,
  ORA_REGEXP_LIKE: oraRegexpLike, ORA_SINGLE: oraSingle, ORA_LOOP: oraLoop,
  ORA_NUM_TEXT: oraNumText, ORA_TEXT_NUM: oraTextNum, ORA_GIVEN: oraGiven, ORA_CAST_TEXT: oraCastText, ORA_CAST_DAY: oraCastDay,
};

// Fonctions de compatibilité et LIKE sensible à la casse, sur chaque base fraîche.
export function registerOracleFunctions(db) {
  for (const [name, fn] of Object.entries(ORACLE_FUNCTIONS)) db.create_function(name, fn);
  db.create_function("ORA_SYSDATE", oraSysdate);
  for (const [name, fn] of Object.entries(MATH_FUNCTIONS)) db.create_function(name, fn);
  // Remplace la fonction median de sql.js, qui lit une date comme un nombre (2024).
  db.create_aggregate("median", {
    init: () => [],
    step: (values, v) => { if (v !== null) values.push(v); return values; },
    finalize: median,
  });
  db.run("PRAGMA case_sensitive_like = ON");
}

// Fonctions + table DUAL : à appeler sur une base vide, avant d'y charger les données (elles
// peuvent appeler ORA_TO_DATE). Page (engine.js), session et générateur (webtd-run.mjs).
export function setupOracle(db) {
  registerOracleFunctions(db);
  db.run(ORACLE_SETUP_SQL);
}
