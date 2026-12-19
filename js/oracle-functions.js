// oracle-functions.js - catalogue des fonctions d'Oracle : ce qu'Oracle connaît, ce que la page
// simule, et l'équivalent Oracle des fonctions d'autres SGBD. Seule liste de fonctions : le
// contrôle strict (oracle-checks.js) et la traduction (oracle-translate.js), les explications (error-explain.js),
// l'autocomplétion et la coloration la lisent. Sans dépendance.
//
// FUNCTIONS : nom → { min, max, usage, simulated, example?, target?, defaults?, kind? }
//   min, max   nombre d'arguments (Infinity : sans limite) ; contrôlé avant l'exécution ;
//   usage      forme, citée dans les messages ;
//   simulated  la page l'exécute comme Oracle (sinon : refus « non simulée ») ;
//   example    [appel, valeur rendue par Oracle] : exécuté par scripts/test-oracle-functions.mjs ;
//   target     fonction ORA_* (ou SQLite) qui l'exécute, defaults : arguments omis ajoutés ;
//   kind       "agrégat" ou "fenêtre" (sinon : fonction de ligne).
// Une fonction absente du catalogue est refusée comme par Oracle (ORA-00904), avec son
// équivalent Oracle s'il est dans OTHER_DBMS.

const f = (min, max, usage, example, more = {}) => ({ min, max, usage, simulated: true, example, ...more });
const agg = (usage, example) => f(1, 1, usage, example, { kind: "agrégat" });
const win = (min, max, usage, example) => f(min, max, usage, example, { kind: "fenêtre" });
const absent = (min, max, usage, more = {}) => ({ min, max, usage, simulated: false, ...more });

export const FUNCTIONS = {
  // Agrégats
  COUNT: agg("COUNT(*), COUNT(colonne) ou COUNT(DISTINCT colonne)", ["COUNT(*)", 1]),
  SUM: agg("SUM(expression)", ["SUM(2)", 2]),
  AVG: agg("AVG(expression)", ["AVG(4)", 4]),
  MIN: agg("MIN(expression)", ["MIN(3)", 3]),
  MAX: agg("MAX(expression)", ["MAX(3)", 3]),
  MEDIAN: agg("MEDIAN(expression)", ["MEDIAN(3)", 3]),
  VARIANCE: agg("VARIANCE(expression)", ["VARIANCE(3)", 0]),
  // Texte
  LENGTH: f(1, 1, "LENGTH(texte)", ["LENGTH('abc')", 3], { target: "ORA_LENGTH" }),
  UPPER: f(1, 1, "UPPER(texte)", ["UPPER('été')", "ÉTÉ"], { target: "ORA_UPPER" }),
  LOWER: f(1, 1, "LOWER(texte)", ["LOWER('ÉTÉ')", "été"], { target: "ORA_LOWER" }),
  INITCAP: f(1, 1, "INITCAP(texte)", ["INITCAP('jean dupont')", "Jean Dupont"], { target: "ORA_INITCAP" }),
  SUBSTR: f(2, 3, "SUBSTR(texte, début [, longueur])", ["SUBSTR('abcdef', 2, 3)", "bcd"],
    { target: "ORA_SUBSTR", defaults: ["NULL"] }),
  INSTR: f(2, 4, "INSTR(texte, motif [, début [, occurrence]])", ["INSTR('abcabc', 'c', 1, 2)", 6],
    { target: "ORA_INSTR", defaults: ["1", "1"] }),
  REPLACE: f(2, 3, "REPLACE(texte, motif [, remplacement])", ["REPLACE('abc', 'b', 'x')", "axc"],
    { target: "ORA_REPLACE", defaults: ["NULL"] }),
  LPAD: f(2, 3, "LPAD(texte, longueur [, remplissage])", ["LPAD('7', 3, '0')", "007"],
    { target: "ORA_LPAD", defaults: ["' '"] }),
  RPAD: f(2, 3, "RPAD(texte, longueur [, remplissage])", ["RPAD('a', 3, '*')", "a**"],
    { target: "ORA_RPAD", defaults: ["' '"] }),
  TRIM: f(1, 1, "TRIM([LEADING | TRAILING | BOTH] [caractère FROM] texte)", ["TRIM(LEADING 'x' FROM 'xxa')", "a"]),
  LTRIM: f(1, 2, "LTRIM(texte [, caractères])", ["LTRIM('xxa', 'x')", "a"], { target: "ORA_LTRIM", defaults: ["' '"] }),
  RTRIM: f(1, 2, "RTRIM(texte [, caractères])", ["RTRIM('axx', 'x')", "a"], { target: "ORA_RTRIM", defaults: ["' '"] }),
  CONCAT: f(2, 2, "CONCAT(texte1, texte2) ou texte1 || texte2", ["CONCAT('a', 'b')", "ab"]),
  REGEXP_LIKE: f(2, 3, "REGEXP_LIKE(texte, motif [, options])",
    ["CASE WHEN REGEXP_LIKE('abc', '^a') THEN 1 ELSE 0 END", 1], { target: "ORA_REGEXP_LIKE", defaults: ["NULL"] }),
  // Valeurs NULL et choix
  NVL: f(2, 2, "NVL(valeur, valeur si NULL)", ["NVL(NULL, 2)", 2], { target: "ORA_NVL", defaults: [] }),
  NVL2: f(3, 3, "NVL2(valeur, si non NULL, si NULL)", ["NVL2(1, 'o', 'n')", "o"], { target: "ORA_NVL2", defaults: [] }),
  COALESCE: f(2, Infinity, "COALESCE(valeur1, valeur2, …)", ["COALESCE(NULL, NULL, 3)", 3]),
  NULLIF: f(2, 2, "NULLIF(valeur1, valeur2)", ["NULLIF(1, 1)", null]),
  DECODE: f(3, Infinity, "DECODE(expression, valeur1, résultat1, …, [défaut])", ["DECODE(2, 1, 'a', 2, 'b', 'c')", "b"]),
  GREATEST: f(1, Infinity, "GREATEST(valeur1, valeur2, …)", ["GREATEST(1, 3, 2)", 3]),
  LEAST: f(1, Infinity, "LEAST(valeur1, valeur2, …)", ["LEAST(1, 3, 2)", 1]),
  // Nombres
  ABS: f(1, 1, "ABS(nombre)", ["ABS(-2)", 2]),
  CEIL: f(1, 1, "CEIL(nombre)", ["CEIL(1.2)", 2]),
  FLOOR: f(1, 1, "FLOOR(nombre)", ["FLOOR(1.8)", 1]),
  SQRT: f(1, 1, "SQRT(nombre)", ["SQRT(16)", 4]),
  POWER: f(2, 2, "POWER(nombre, exposant)", ["POWER(2, 3)", 8]),
  MOD: f(2, 2, "MOD(dividende, diviseur)", ["MOD(7, 3)", 1], { target: "ORA_MOD", defaults: [] }),
  ROUND: f(1, 2, "ROUND(valeur [, décimales])", ["ROUND(2.567, 2)", 2.57], { target: "ORA_ROUND", defaults: ["NULL"] }),
  TRUNC: f(1, 2, "TRUNC(valeur [, décimales ou format])", ["TRUNC(2.567, 1)", 2.5], { target: "ORA_TRUNC", defaults: ["NULL"] }),
  SIGN: f(1, 1, "SIGN(nombre)", ["SIGN(-3)", -1]),
  EXP: f(1, 1, "EXP(nombre)", ["EXP(0)", 1]),
  LN: f(1, 1, "LN(nombre)", ["LN(1)", 0]),
  LOG: f(2, 2, "LOG(base, nombre)", ["LOG(10, 100)", 2]),
  SIN: f(1, 1, "SIN(angle)", ["SIN(0)", 0]),
  COS: f(1, 1, "COS(angle)", ["COS(0)", 1]),
  TAN: f(1, 1, "TAN(angle)", ["TAN(0)", 0]),
  ASIN: f(1, 1, "ASIN(nombre)", ["ASIN(0)", 0]),
  ACOS: f(1, 1, "ACOS(nombre)", ["ACOS(1)", 0]),
  ATAN: f(1, 1, "ATAN(nombre)", ["ATAN(0)", 0]),
  ATAN2: f(2, 2, "ATAN2(y, x)", ["ATAN2(0, 1)", 0]),
  SINH: f(1, 1, "SINH(nombre)", ["SINH(0)", 0]),
  COSH: f(1, 1, "COSH(nombre)", ["COSH(0)", 1]),
  TANH: f(1, 1, "TANH(nombre)", ["TANH(0)", 0]),
  // Conversions et dates
  TO_CHAR: f(1, 3, "TO_CHAR(valeur [, format [, 'NLS_DATE_LANGUAGE=FRENCH']])", ["TO_CHAR(12.5)", "12.5"],
    { target: "ORA_TO_CHAR", defaults: ["NULL"], nls: "ORA_TO_CHAR_NLS" }),
  TO_DATE: f(1, 3, "TO_DATE(texte [, format [, 'NLS_DATE_LANGUAGE=FRENCH']])",
    ["TO_CHAR(TO_DATE('15/03/2024', 'DD/MM/YYYY'), 'YYYY-MM-DD')", "2024-03-15"],
    { target: "ORA_TO_DATE", defaults: ["NULL"], nls: "ORA_TO_DATE_NLS" }),
  TO_TIMESTAMP: f(1, 3, "TO_TIMESTAMP(texte, format)",
    ["TO_CHAR(TO_TIMESTAMP('15/03/2024 18:30', 'DD/MM/YYYY HH24:MI'), 'HH24:MI')", "18:30"],
    { target: "ORA_TO_DATE", defaults: ["NULL"], nls: "ORA_TO_DATE_NLS" }),
  NUMTODSINTERVAL: f(2, 2, "NUMTODSINTERVAL(n, 'DAY' | 'HOUR' | 'MINUTE' | 'SECOND')",
    ["TO_CHAR(DATE '2024-03-15' + NUMTODSINTERVAL(90, 'MINUTE'), 'HH24:MI')", "01:30"], { target: "ORA_DS_INTERVAL" }),
  NUMTOYMINTERVAL: f(2, 2, "NUMTOYMINTERVAL(n, 'MONTH' | 'YEAR')",
    ["TO_CHAR(DATE '2024-03-15' + NUMTOYMINTERVAL(2, 'MONTH'), 'YYYY-MM-DD')", "2024-05-15"], { target: "ORA_YM_INTERVAL" }),
  TO_NUMBER: f(1, 1, "TO_NUMBER(texte)", ["TO_NUMBER('12.5')", 12.5], { target: "ORA_TO_NUMBER", defaults: [], oracleMax: 3 }),
  CAST: f(1, 1, "CAST(valeur AS type)", ["CAST('12' AS NUMBER)", 12]),
  EXTRACT: f(1, 1, "EXTRACT(YEAR FROM date)", ["EXTRACT(YEAR FROM DATE '2024-03-15')", 2024]),
  ADD_MONTHS: f(2, 2, "ADD_MONTHS(date, nombre de mois)",
    ["TO_CHAR(ADD_MONTHS(DATE '2024-01-31', 1), 'YYYY-MM-DD')", "2024-02-29"], { target: "ORA_ADD_MONTHS", defaults: [] }),
  MONTHS_BETWEEN: f(2, 2, "MONTHS_BETWEEN(date1, date2)",
    ["MONTHS_BETWEEN(DATE '2024-03-15', DATE '2024-01-15')", 2], { target: "ORA_MONTHS_BETWEEN", defaults: [] }),
  LAST_DAY: f(1, 1, "LAST_DAY(date)", ["TO_CHAR(LAST_DAY(DATE '2024-02-10'), 'YYYY-MM-DD')", "2024-02-29"],
    { target: "ORA_LAST_DAY", defaults: [] }),
  // Fonctions de fenêtrage (… OVER (…))
  RANK: win(0, 0, "RANK() OVER (ORDER BY …)", ["RANK() OVER (ORDER BY 1)", 1]),
  DENSE_RANK: win(0, 0, "DENSE_RANK() OVER (ORDER BY …)", ["DENSE_RANK() OVER (ORDER BY 1)", 1]),
  ROW_NUMBER: win(0, 0, "ROW_NUMBER() OVER (ORDER BY …)", ["ROW_NUMBER() OVER (ORDER BY 1)", 1]),
  CUME_DIST: win(0, 0, "CUME_DIST() OVER (ORDER BY …)", ["CUME_DIST() OVER (ORDER BY 1)", 1]),
  PERCENT_RANK: win(0, 0, "PERCENT_RANK() OVER (ORDER BY …)", ["PERCENT_RANK() OVER (ORDER BY 1)", 0]),
  NTILE: win(1, 1, "NTILE(n) OVER (ORDER BY …)", ["NTILE(2) OVER (ORDER BY 1)", 1]),
  LAG: win(1, 3, "LAG(valeur [, décalage [, défaut]]) OVER (ORDER BY …)", ["LAG(5) OVER (ORDER BY 1)", null]),
  LEAD: win(1, 3, "LEAD(valeur [, décalage [, défaut]]) OVER (ORDER BY …)", ["LEAD(5) OVER (ORDER BY 1)", null]),
  FIRST_VALUE: win(1, 1, "FIRST_VALUE(valeur) OVER (ORDER BY …)", ["FIRST_VALUE(5) OVER (ORDER BY 1)", 5]),
  LAST_VALUE: win(1, 1, "LAST_VALUE(valeur) OVER (ORDER BY …)", ["LAST_VALUE(5) OVER (ORDER BY 1)", 5]),
  NTH_VALUE: win(2, 2, "NTH_VALUE(valeur, n) OVER (ORDER BY …)", ["NTH_VALUE(5, 1) OVER (ORDER BY 1)", 5]),
  RATIO_TO_REPORT: win(1, 1, "RATIO_TO_REPORT(valeur) OVER ([PARTITION BY …])", ["RATIO_TO_REPORT(5) OVER ()", 1]),
  // Requêtes hiérarchiques (bloc avec CONNECT BY)
  SYS_CONNECT_BY_PATH: f(2, 2, "SYS_CONNECT_BY_PATH(colonne, séparateur)",
    ["(SELECT MAX(SYS_CONNECT_BY_PATH(dummy, '/')) FROM DUAL CONNECT BY LEVEL <= 2)", "/X/X"]),
  CONNECT_BY_ROOT: f(1, 1, "CONNECT_BY_ROOT colonne",
    ["(SELECT MIN(CONNECT_BY_ROOT dummy) FROM DUAL CONNECT BY LEVEL <= 2)", "X"]),
  // Fonctions d'Oracle que la page ne simule pas
  STDDEV: absent(1, 1, "STDDEV(expression)", { kind: "agrégat" }),
  STDDEV_POP: absent(1, 1, "STDDEV_POP(expression)", { kind: "agrégat" }),
  STDDEV_SAMP: absent(1, 1, "STDDEV_SAMP(expression)", { kind: "agrégat" }),
  VAR_POP: absent(1, 1, "VAR_POP(expression)", { kind: "agrégat" }),
  VAR_SAMP: absent(1, 1, "VAR_SAMP(expression)", { kind: "agrégat" }),
  CORR: absent(2, 2, "CORR(expr1, expr2)", { kind: "agrégat" }),
  COVAR_POP: absent(2, 2, "COVAR_POP(expr1, expr2)", { kind: "agrégat" }),
  COVAR_SAMP: absent(2, 2, "COVAR_SAMP(expr1, expr2)", { kind: "agrégat" }),
  LISTAGG: absent(1, 2, "LISTAGG(colonne, séparateur) WITHIN GROUP (ORDER BY …)", { kind: "agrégat" }),
  COLLECT: absent(1, 1, "COLLECT(colonne)", { kind: "agrégat" }),
  GROUPING: absent(1, 1, "GROUPING(colonne)", { kind: "agrégat" }),
  GROUPING_ID: absent(1, Infinity, "GROUPING_ID(colonne, …)", { kind: "agrégat" }),
  CHR: absent(1, 1, "CHR(code)"),
  ASCII: absent(1, 1, "ASCII(texte)"),
  TRANSLATE: absent(3, 3, "TRANSLATE(texte, de, vers)"),
  SOUNDEX: absent(1, 1, "SOUNDEX(texte)"),
  REGEXP_REPLACE: absent(2, 6, "REGEXP_REPLACE(texte, motif [, remplacement …])"),
  REGEXP_SUBSTR: absent(2, 6, "REGEXP_SUBSTR(texte, motif […])"),
  REGEXP_INSTR: absent(2, 7, "REGEXP_INSTR(texte, motif […])"),
  REGEXP_COUNT: absent(2, 4, "REGEXP_COUNT(texte, motif […])"),
  NEXT_DAY: absent(2, 2, "NEXT_DAY(date, jour)"),
  BITAND: absent(2, 2, "BITAND(n1, n2)"),
  REMAINDER: absent(2, 2, "REMAINDER(n1, n2)"),
  NANVL: absent(2, 2, "NANVL(n1, n2)"),
  LNNVL: absent(1, 1, "LNNVL(condition)"),
  LENGTHB: absent(1, 1, "LENGTHB(texte)"),
  SUBSTRB: absent(2, 3, "SUBSTRB(texte, début [, longueur])"),
  TO_NCHAR: absent(1, 3, "TO_NCHAR(valeur [, format])"),
  TO_CLOB: absent(1, 1, "TO_CLOB(valeur)"),
  DUMP: absent(1, 4, "DUMP(expression)"),
  VSIZE: absent(1, 1, "VSIZE(expression)"),
  SYS_CONTEXT: absent(2, 3, "SYS_CONTEXT(espace, paramètre)"),
  SYS_GUID: absent(0, 0, "SYS_GUID()"),
  ROWIDTOCHAR: absent(1, 1, "ROWIDTOCHAR(rowid)"),
  NEW_TIME: absent(3, 3, "NEW_TIME(date, fuseau1, fuseau2)"),
  FROM_TZ: absent(2, 2, "FROM_TZ(horodatage, fuseau)"),
  JSON_VALUE: absent(2, 2, "JSON_VALUE(document, chemin)"),
  JSON_QUERY: absent(2, 2, "JSON_QUERY(document, chemin)"),
  JSON_OBJECT: absent(0, Infinity, "JSON_OBJECT(clé VALUE valeur, …)"),
  JSON_ARRAY: absent(0, Infinity, "JSON_ARRAY(valeur, …)"),
  JSON_TABLE: absent(2, Infinity, "JSON_TABLE(document, chemin COLUMNS (…))"),
  XMLTABLE: absent(1, Infinity, "XMLTABLE(…)"),
  CONTAINS: absent(2, 3, "CONTAINS(colonne, texte)"),
  PERCENTILE_CONT: absent(1, 1, "PERCENTILE_CONT(fraction) WITHIN GROUP (ORDER BY …)", { kind: "agrégat" }),
  PERCENTILE_DISC: absent(1, 1, "PERCENTILE_DISC(fraction) WITHIN GROUP (ORDER BY …)", { kind: "agrégat" }),
  ANY_VALUE: absent(1, 1, "ANY_VALUE(expression)", { kind: "agrégat" }),
  APPROX_COUNT_DISTINCT: absent(1, 1, "APPROX_COUNT_DISTINCT(expression)", { kind: "agrégat" }),
  STATS_MODE: absent(1, 1, "STATS_MODE(expression)", { kind: "agrégat" }),
};

// Mots réservés d'Oracle 23ai : V$RESERVED_WORDS, RESERVED = 'Y' ou RES_SEMI = 'Y' (mots seuls,
// sans symboles), relevés sur Oracle Free 23.26.4. Chacun est refusé comme nom de colonne
// (ORA-03050) et de table (ORA-00903) ; comme alias ou nom de CTE, voir checkOracle.
// FIRST, KEY, NEXT… ne sont pas réservés : Oracle les admet comme noms.
// Vérifiés sous Oracle par verify-oracle-parity (mots réservés).
export const RESERVED = new Set(`
  ACCESS ADD ALL ALTER AND ANY AS ASC AUDIT BETWEEN BY CHAR CHECK CLUSTER COLUMN COMMENT
  COMPRESS CONNECT CREATE CURRENT DATE DECIMAL DEFAULT DELETE DESC DISTINCT DROP ELSE EXCEPT
  EXCLUSIVE EXISTS FILE FLOAT FOR FROM GRANT GROUP HAVING IDENTIFIED IMMEDIATE IN INCREMENT
  INDEX INITIAL INSERT INTEGER INTERSECT INTO IS LEVEL LIKE LOCK LONG MAXEXTENTS MINUS MLSLABEL
  MODE MODIFY NOAUDIT NOCOMPRESS NOT NOWAIT NULL NUMBER OF OFFLINE ON ONLINE OPTION OR ORDER
  PCTFREE PRIOR PUBLIC RAW RENAME RESOURCE REVOKE ROW ROWID ROWNUM ROWS SELECT SESSION SET SHARE
  SIZE SMALLINT START SUCCESSFUL SYNONYM SYSDATE TABLE THEN TO TRIGGER UID UNION UNIQUE UPDATE
  USER VALIDATE VALUES VARCHAR VARCHAR2 VIEW WHENEVER WHERE WITH`.trim().split(/\s+/));

// Agrégats d'Oracle (contrôles GROUP BY, ORA-00934, ORA-00937), simulés ou non.
export const AGGREGATES = new Set(Object.keys(FUNCTIONS).filter((name) => FUNCTIONS[name].kind === "agrégat"));

// Fonctions d'autres SGBD → équivalent Oracle, cité dans le refus.
export const OTHER_DBMS = {
  LEN: "LENGTH(texte)", CHAR_LENGTH: "LENGTH(texte)", CHARACTER_LENGTH: "LENGTH(texte)",
  IFNULL: "NVL(valeur, valeur si NULL)", ISNULL: "NVL(valeur, valeur si NULL)",
  NOW: "SYSDATE", GETDATE: "SYSDATE", CURDATE: "SYSDATE", CURRENT_TIMESTAMP: "SYSDATE",
  SUBSTRING: "SUBSTR(texte, début [, longueur])", MID: "SUBSTR(texte, début [, longueur])",
  CHARINDEX: "INSTR(texte, motif)", LOCATE: "INSTR(texte, motif)", POSITION: "INSTR(texte, motif)",
  UCASE: "UPPER(texte)", LCASE: "LOWER(texte)", CEILING: "CEIL(nombre)", POW: "POWER(nombre, exposant)",
  TRUNCATE: "TRUNC(nombre [, décimales])", DATE_FORMAT: "TO_CHAR(date, format)",
  STRFTIME: "TO_CHAR(date, format)", STR_TO_DATE: "TO_DATE(texte, format)",
  YEAR: "EXTRACT(YEAR FROM date)", MONTH: "EXTRACT(MONTH FROM date)", DAY: "EXTRACT(DAY FROM date)",
  DATEDIFF: "la différence de deux dates (date2 - date1, en jours)",
  DATE_ADD: "date + nombre de jours, ou ADD_MONTHS(date, n)", GROUP_CONCAT: "LISTAGG(colonne, ', ')",
  STRING_AGG: "LISTAGG(colonne, ', ')",
  IIF: "CASE WHEN condition THEN valeur1 ELSE valeur2 END",
  IF: "CASE WHEN condition THEN valeur1 ELSE valeur2 END",
};

// Fonctions que la page exécute, par ordre alphabétique (autocomplétion, coloration).
export const SIMULATED = Object.keys(FUNCTIONS).filter((name) => FUNCTIONS[name].simulated).sort();

// ── Rapprochement de noms (fautes de frappe) ; aussi utilisé par error-explain.js ──

// Distance d'édition (Damerau-Levenshtein restreinte), sans tenir compte de la casse.
export function distance(a, b) {
  a = a.toUpperCase(); b = b.toUpperCase();
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
    }
  }
  return d[a.length][b.length];
}

// Nom le plus proche de word parmi names (faute de frappe, nom tronqué), ou null.
export function closest(word, names) {
  let best = null, bestScore = Infinity;
  for (const name of names) {
    if (name.toUpperCase() === word.toUpperCase()) continue;
    const d = distance(word, name);
    const limit = Math.max(1, Math.min(2, Math.floor(Math.min(word.length, name.length) / 3)));
    const prefix = Math.min(word.length, name.length) >= 4 &&
      (name.toUpperCase().startsWith(word.toUpperCase()) || word.toUpperCase().startsWith(name.toUpperCase()));
    const score = d <= limit ? d : prefix ? limit + 0.5 : Infinity;
    if (score < bestScore) { best = name; bestScore = score; }
  }
  return best;
}

// ── Refus d'un appel, comme Oracle ───────────────────────────────────────────

// Erreur d'Oracle pour l'appel name(… n arguments …), avec l'explication ; null s'il est
// valide et simulé ; n === null : nombre d'arguments inconnu, non contrôlé. written : le nom
// comme Oracle le cite (en majuscules, sauf entre guillemets) ; distinct : COUNT(DISTINCT …).
export function functionError(name, n, written = name.toUpperCase(), distinct = false) {
  const up = name.toUpperCase();
  const fn = FUNCTIONS[up];
  if (!fn) {
    const head = `ORA-00904: "${written}": invalid identifier`;
    if (OTHER_DBMS[up]) return `${head} - ${up} n'existe pas en Oracle : utilisez ${OTHER_DBMS[up]}.`;
    const near = closest(up, SIMULATED);
    return near ? `${head} - ${up} n'est pas une fonction courante d'Oracle : vouliez-vous dire ${near} ?`
      : `${head} - ${up} n'est pas une fonction courante d'Oracle.`;
  }
  if (!fn.simulated) {
    return `${up} est une fonction Oracle que cette page ne simule pas : exécutez cette requête sous Oracle ` +
      "(Oracle Live SQL) ou écrivez-la autrement.";
  }
  // Forme qu'Oracle accepte mais que la page ne simule pas (TO_CHAR avec paramètre NLS…).
  if (n !== null && n > fn.max && n <= (fn.oracleMax ?? fn.max)) {
    return `${up} à ${n} arguments est une forme d'Oracle que cette page ne simule pas : elle connaît ` +
      `${fn.usage}. Exécutez cette requête sous Oracle (Oracle Live SQL) ou écrivez-la autrement.`;
  }
  if (n !== null && (n < fn.min || n > (fn.oracleMax ?? fn.max))) return argumentsError(up, n, distinct);
  return null;
}

// ORA-00909 / 00938 / 00939 pour name appelée avec n arguments, avec sa forme.
export function argumentsError(name, n, distinct = false) {
  const { min, usage } = FUNCTIONS[name];
  const max = FUNCTIONS[name].oracleMax ?? FUNCTIONS[name].max;   // bornes d'Oracle
  const code = min === max ? "ORA-00909: invalid number of arguments"
    : n < min ? "ORA-00938: not enough arguments for function" : "ORA-00939: too many arguments for function";
  if (name === "COUNT" && distinct && n > 1) {
    return `${code} - COUNT(DISTINCT …) ne prend qu'une colonne : pour compter les combinaisons ` +
      "distinctes de plusieurs colonnes, SELECT COUNT(*) FROM (SELECT DISTINCT a, b FROM …) T.";
  }
  return `${code} - ${name} s'écrit ${usage} ; ici ${n} argument${n > 1 ? "s" : ""}.`;
}
