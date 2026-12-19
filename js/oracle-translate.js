// oracle-translate.js - couche de compatibilité Oracle → SQLite (navigateur).
//
// Les pages web des TD simulent Oracle, SGBD du cours, avec SQLite (sql.js). Ce module est
// la seule implémentation de cette traduction (docs/adr/0001-simulation-oracle-en-javascript.md) :
// la page l'exécute, le générateur aussi (scripts/webtd-run.mjs) pour précalculer les
// empreintes attendues. Le comportement attendu est défini par Oracle lui-même
// (scripts/oracle-compat-probes.json, vérifié par scripts/verify-oracle-parity.py) ; tests
// sans Oracle : scripts/test-oracle-compat.mjs.
//
// translateOracle(sql), idempotente, laisse intacts chaînes, identifiants entre guillemets,
// commentaires et instructions CREATE TABLE / ALTER TABLE (SQLite y interdit les fonctions
// non déterministes, que sql.js ne sait pas déclarer), sauf la requête d'un CREATE TABLE … AS :
//   - comparaisons quantifiées ALL / ANY / SOME (sql-quantifiers.js) ;
//   - opérateurs binaires + - * / || → ORA_ADD, ORA_SUB, ORA_MUL, ORA_DIV, ORA_CONCAT, en respectant
//     les priorités d'Oracle (* / % > + - ||), l'associativité à gauche et le moins unaire ;
//   - fonctions Oracle → ORA_<NOM>(…) avec arguments optionnels complétés (NVL, NVL2, MOD,
//     LPAD, RPAD, INITCAP, SUBSTR, INSTR, REGEXP_LIKE, TO_NUMBER, TO_CHAR, TO_DATE,
//     ADD_MONTHS, MONTHS_BETWEEN, LAST_DAY, TRUNC) ; DECODE → CASE ; GREATEST / LEAST →
//     MAX / MIN scalaires ; EXTRACT(YEAR FROM d) → ORA_EXTRACT('YEAR', d) ;
//     TRIM([LEADING|TRAILING|BOTH] [c] FROM s), TRIM(s) → ORA_TRIM(mode, c, s) ;
//   - opérande comparé à une date → ORA_AS_DATE, à un nombre → ORA_AS_NUM ;
//   - SYSDATE → ORA_SYSDATE() ; littéral DATE '…' → ('…') ; '' → NULL (Oracle) ;
//   - requête entre parenthèses en tête d'instruction ou autour d'une opération ensembliste
//     ((SELECT …) UNION (SELECT …)) : parenthèses retirées, ou SELECT * FROM (…) si le membre
//     a son propre ORDER BY / FETCH, une opération ensembliste ou un WITH ;
//   - MINUS → EXCEPT ; OFFSET n ROWS / FETCH FIRST n ROWS ONLY → LIMIT / OFFSET ;
//   - ORDER BY : NULL en dernier en ordre croissant, en premier en décroissant (Oracle) ;
//   - START WITH / CONNECT BY → WITH RECURSIVE (classe Hierarchy).
// Les fonctions ORA_… sont posées sur la base par setupOracle (oracle-install.js) et écrites dans
// oracle-values.js, oracle-calendar.js, oracle-formats.js et oracle-text.js.

import { rewriteQuantifiers } from "./sql-quantifiers.js";
import { FUNCTIONS } from "./oracle-functions.js";
import { KEYWORDS, joinOperators } from "./sql-tokens.js";
import { SqlReader, ALIAS_WORDS } from "./query-reading.js";
import { rewriteAnalytic, rewriteNullTreatment } from "./oracle-analytic.js";
import { rewriteClauseOrder, rewriteDoubledParens } from "./oracle-clauses.js";
import { rewriteRecursive } from "./oracle-recursive.js";
import { rewriteCommaJoins, rewriteNestedJoins } from "./oracle-types.js";
import { rewriteGrouping, unwrapGroupBy } from "./oracle-grouping.js";
import { timestampLiteral } from "./oracle-calendar.js";
import { EXTRACT_FIELDS } from "./oracle-checks.js";
import { rewriteHierarchical } from "./oracle-hierarchy.js";
import { rewriteNestedAggregates } from "./oracle-nested.js";
import { rewriteQueryMembers } from "./oracle-members.js";
import { rewriteScalarSubqueries } from "./oracle-scalar.js";

const HOUR_LITERAL = /^'\s*[0-9]{1,2}\s*(?:[:hH]\s*[0-9]{0,2}(?::[0-9]{0,2})?)?\s*'$/;
const COMPARISONS = ["=", "<>", "!=", "<", "<=", ">", ">="];
const LEVELS = [["*", "/", "%"], ["+", "-", "||"]];
const WRAP = { "+": "ORA_ADD", "-": "ORA_SUB", "*": "ORA_MUL", "/": "ORA_DIV", "||": "ORA_CONCAT" };
// Fonctions calculées par SQLite en flottant : leur résultat passe par ORA_SNAP (0.1 + 0.2 = 0.3).
const FLOATING = ["SUM", "AVG", "POWER"];
// Une fonction JavaScript rend toujours un réel à SQLite (12.0 pour 12). ORA_MUL et ORA_SNAP rendent
// l'écriture du nombre, que ce CAST relit : 12 reste un entier (LENGTH(q * 4)), et la comparaison
// avec un texte se fait en nombre (q * 4 = '12').
const numeric = (call) => `CAST(${call} AS NUMERIC)`;

// Traduction d'un intervalle d'années ou de mois, seul, multiplié (sans le CAST d'un nombre) ou divisé.
const INTERVAL = /^(?:\(\s*|ORA_DIV\()*(?:ORA_YM|ORA_MUL\()/;

const NUMBER_TYPES = ["NUMBER", "NUMERIC", "DECIMAL", "DEC"];
const FLOAT_TYPES = ["FLOAT", "REAL", "DOUBLE", "BINARY_DOUBLE", "BINARY_FLOAT"];

// "X" → [X] : SQLite prend "X" pour une chaîne si aucune colonne X n'existe ; [X] est
// toujours un identifiant, comme "X" sous Oracle.
function bracket(text) {
  if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) {
    const inner = text.slice(1, -1).replace(/""/g, '"');
    if (!inner.includes("]")) return `[${inner}]`;
  }
  return text;
}

// Traduction d'un texte Oracle en SQLite, jeton par jeton (translateOracle).
class Rewriter extends SqlReader {
  group(k, m) {
    if (m === k + 1) return this.t[k].text + this.gap(k, m) + this.t[m].text;
    return this.t[k].text + this.gap(k, k + 1) + this.transform(k + 1, m) +
      this.gap(m - 1, m) + this.t[m].text;
  }

  string(k) {
    return /^[Nn]?''$/.test(this.t[k].text) ? "NULL" : this.t[k].text.replace(/^[Nn]/, "");
  }

  call(name, k, m) {
    if (name === "EXTRACT") {
      if (m - k >= 4 && this.t[k + 1].kind === "id" &&
          EXTRACT_FIELDS.includes(this.t[k + 1].upper) && this.isWord(k + 2, "FROM")) {
        return `ORA_EXTRACT('${this.t[k + 1].upper}', ${this.transform(k + 3, m)})`;
      }
      return null;
    }
    if (name === "CAST") return this.cast(k, m);
    if (name === "TRIM") return this.trim(k, m);
    if (m === k + 1) return null;
    const args = this.splitTop(k + 1, m);
    if (args.some(([a, b]) => a === b)) return null;
    const texts = args.map(([a, b]) => this.transform(a, b));
    const n = texts.length;
    if (name === "DECODE") {
      if (n < 3) return null;
      const expr = texts[0], rest = texts.slice(1);
      const whens = [];
      for (let i = 0; i < rest.length - 1; i += 2) whens.push(`WHEN (${expr}) IS (${rest[i]}) THEN ${rest[i + 1]}`);
      const other = rest.length % 2 ? ` ELSE ${rest[rest.length - 1]}` : "";
      return `CASE ${whens.join(" ")}${other} END`;
    }
    if ((name === "CONCAT" || name === "ORA_CONCAT") && n === 2) {
      // CONCAT d'Oracle = || : NULL ignoré, résultat vide → NULL (concat de SQLite rend '').
      const kept = args.map(([a, b], i) => (b === a + 1 && /^[Nn]?''$/.test(this.t[a].text) ? "''" : texts[i]));
      return `ORA_CONCAT(${kept.join(", ")})`;
    }
    if (name === "GREATEST" || name === "LEAST") {
      if (n === 1) return `(${texts[0]})`;
      return `${name === "GREATEST" ? "MAX" : "MIN"}(${texts.join(", ")})`;
    }
    const { target, min, max, defaults = [], nls } = FUNCTIONS[name];
    if (n > 1 && GIVEN_ARGS[name] < n) texts[GIVEN_ARGS[name]] = this.given(args[GIVEN_ARGS[name]], texts[GIVEN_ARGS[name]]);
    if (n === 3 && nls) return `${nls}(${texts.join(", ")})`;
    if (n < min || n > max) return null;
    return `${target}(${texts.concat(defaults.slice(n - min)).join(", ")})`;
  }

  // Argument facultatif écrit par l'étudiant : NULL y rend NULL sous Oracle, alors que le NULL
  // ajouté pour un argument omis veut dire « valeur par défaut » : ORA_GIVEN les distingue.
  given([a, b], text) {
    const alone = b === a + 1 ? this.t[a] : null;
    if (alone?.kind === "num") return text;
    if (alone?.kind === "str") return /^[Nn]?''$/.test(alone.text) ? "''" : text;
    return `ORA_GIVEN(${text})`;
  }

  // TRIM([LEADING|TRAILING|BOTH] [c] FROM s) et TRIM(s) → ORA_TRIM(mode, c, s) : SQLite ne
  // connaît pas la première forme ; Oracle rend NULL une chaîne vidée et n'admet qu'un
  // caractère (ORA-30001). Une forme invalide (TRIM(FROM s), TRIM(s, c)…) reste à SQLite.
  trim(k, m) {
    let i = k + 1;
    const mode = this.isWord(i, "LEADING", "TRAILING", "BOTH") ? this.t[i++].upper : null;
    let from = null, depth = 0;
    for (let x = i; x < m && from === null; x++) {
      depth += (this.isOp(x, "(") ? 1 : 0) - (this.isOp(x, ")") ? 1 : 0);
      if (depth === 0 && this.isWord(x, "FROM")) from = x;
    }
    if (from === null) {
      if (mode || i === m || this.splitTop(i, m).length !== 1) return null;
      return `ORA_TRIM('BOTH', ' ', ${this.transform(i, m)})`;
    }
    if (from + 1 >= m || (!mode && from === i) || this.splitTop(from + 1, m).length !== 1) return null;
    const set = from === i ? "' '" : this.transform(i, from);
    return `ORA_TRIM('${mode ?? "BOTH"}', ${set}, ${this.transform(from + 1, m)})`;
  }

  // CAST(expr AS type) avec sémantique Oracle (NUMBER(p,s) arrondit, etc.).
  cast(k, m) {
    let depth = 0, asIdx = null;
    for (let x = k + 1; x < m; x++) {
      depth += (this.isOp(x, "(") ? 1 : 0) - (this.isOp(x, ")") ? 1 : 0);
      if (depth === 0 && this.isWord(x, "AS")) asIdx = x;
    }
    if (asIdx === null || asIdx === k + 1 || asIdx + 1 >= m || this.t[asIdx + 1].kind !== "id") return null;
    const expr = this.transform(k + 1, asIdx), tname = this.t[asIdx + 1].upper;
    if (this.isWord(k + 1, "ORA_MUL", "ORA_SNAP")) return numeric(expr);   // SQL déjà traduit
    let params = [];
    if (this.isOp(asIdx + 2, "(")) {
      const g = this.matchParen(asIdx + 2, m);
      if (g !== null) {
        for (let x = asIdx + 3; x < g; x++) if (this.t[x].kind === "num") params.push(this.t[x].text);
      }
    }
    if (NUMBER_TYPES.includes(tname)) {
      if (params.length) return `ORA_ROUND(${expr}, ${params.length > 1 ? params[1] : "0"})`;
      return `ORA_TO_NUMBER(${expr})`;
    }
    if (["INTEGER", "INT", "SMALLINT"].includes(tname)) return `ORA_ROUND(${expr}, 0)`;
    if (FLOAT_TYPES.includes(tname)) return `ORA_TO_NUMBER(${expr})`;
    // Texte : coupé à la taille du type, en octets, ou en caractères (n CHAR, types nationaux).
    // unit : 1 pour des caractères, plus 2 pour un type complété par des blancs.
    const unit = (tname.startsWith("N") || (this.isOp(asIdx + 2, "(") && this.isWord(asIdx + 4, "CHAR")) ? 1 : 0) +
      (tname.endsWith("CHAR") && tname !== "VARCHAR" ? 2 : 0);
    const cut = (size) => `ORA_CAST_TEXT(${expr}, ${size}, ${unit})`;
    if (["VARCHAR2", "VARCHAR", "NVARCHAR2"].includes(tname)) {
      return params.length ? cut(params[0]) : `ORA_TO_CHAR(${expr}, NULL)`;
    }
    if (["CHAR", "NCHAR"].includes(tname)) {
      const size = params.length ? params[0] : "1";
      return `ORA_RPAD(${cut(size)}, ${size}, ' ')`;
    }
    // TIMESTAMP : rangé comme une DATE, sans fraction de seconde ni fuseau.
    if (["DATE", "TIMESTAMP"].includes(tname)) return `ORA_CAST_DATE(${expr})`;
    return null;
  }

  // Analyse d'expression arithmétique
  atom(k, j) {
    if (k >= j) return null;
    const { kind, text, upper: up } = this.t[k];
    let nxt, out, callable = false;
    if (this.isOp(k, "(")) {
      const m = this.matchParen(k, j);
      if (m === null) return null;
      nxt = m + 1; out = this.group(k, m);
    } else if (kind === "num") {
      nxt = k + 1; out = text;
    } else if (kind === "str") {
      nxt = k + 1; out = this.string(k);
    } else if (kind === "qid") {
      nxt = k + 1; out = bracket(text); callable = true;
    } else if (kind === "id") {
      if (up === "CASE") {
        const m = this.matchCase(k, j);
        if (m === null) return null;
        nxt = m + 1; out = this.group(k, m);
      } else if (up === "TIMESTAMP" && k + 1 < j && this.t[k + 1].kind === "str" && timestampLiteral(this.t[k + 1].text) !== null) {
        // Littéral TIMESTAMP '…' : texte ISO, minuit réduit à la date (forme des DATE stockées).
        nxt = k + 2; out = `(${timestampLiteral(this.t[k + 1].text)})`;
      } else if (up === "INTERVAL" && k + 1 < j && this.t[k + 1].kind === "str" && this.interval(k, j) !== null) {
        ({ nxt, out } = this.interval(k, j));
      } else if (KEYWORDS.has(up)) {
        return null;
      } else if (up === "DATE" && k + 1 < j && this.t[k + 1].kind === "str") {
        // Littéral DATE '…' entre parenthèses : rewriteDateOperands ne le prend pas pour un texte.
        nxt = k + 2; out = `(${this.string(k + 1)})`;
      } else if (CLOCK.includes(up) && !this.isOp(k + 1, "(", ".")) {
        nxt = k + 1; out = "ORA_SYSDATE()";
      } else {
        nxt = k + 1; out = text; callable = true;
        const special = FUNCTIONS[up]?.target || ["DECODE", "CONCAT", "ORA_CONCAT", "GREATEST", "LEAST", "EXTRACT", "CAST", "TRIM"].includes(up);
        if (special && this.isOp(k + 1, "(") && !(k > 0 && this.isOp(k - 1, ".")) &&
            (up !== "TRIM" || (this.trimCall(k) && !this.inCreateIndex(k)))) {
          const m = this.matchParen(k + 1, j);
          const translated = m !== null ? this.call(up, k + 1, m) : null;
          if (translated !== null) {
            nxt = m + 1; out = translated; callable = false;
          }
        }
      }
    } else {
      return null;
    }
    while (nxt < j) {
      if (this.isOp(nxt, ".") && nxt + 1 < j &&
          (this.t[nxt + 1].kind === "id" || this.t[nxt + 1].kind === "qid" || this.isOp(nxt + 1, "*"))) {
        out += this.gap(nxt - 1, nxt) + "." + this.gap(nxt, nxt + 1) + this.t[nxt + 1].text;
        nxt += 2;
      } else if (callable && this.isOp(nxt, "(")) {
        const m = this.matchParen(nxt, j);
        if (m === null) break;
        out += this.gap(nxt - 1, nxt) + this.group(nxt, m);
        nxt = m + 1; callable = false;
        // Fonction de fenêtrage / agrégat filtré : OVER (…), OVER nom, FILTER (…)
        while (this.isWord(nxt, "OVER", "FILTER") && nxt + 1 < j) {
          if (this.isOp(nxt + 1, "(")) {
            const m2 = this.matchParen(nxt + 1, j);
            if (m2 === null) break;
            out += this.gap(nxt - 1, nxt) + this.t[nxt].text + this.gap(nxt, nxt + 1) + this.group(nxt + 1, m2);
            nxt = m2 + 1;
          } else if (this.t[nxt + 1].kind === "id" && this.isWord(nxt, "OVER")) {
            out += this.gap(nxt - 1, nxt) + this.t[nxt].text + this.gap(nxt, nxt + 1) + this.t[nxt + 1].text;
            nxt += 2;
          } else {
            break;
          }
        }
        if (kind === "id" && nxt > k + 1 && FLOATING.includes(up) && !this.isOp(k - 1, ".") &&
            !(this.isOp(k - 1, "(") && this.isWord(k - 2, "ORA_SNAP"))) out = numeric(`ORA_SNAP(${out})`);
      } else {
        break;
      }
    }
    return [nxt, out];
  }

  unary(k, j) {
    const start = k;
    while (this.isOp(k, "+", "-")) k++;
    const res = this.atom(k, j);
    if (res === null) return null;
    let [nxt, out] = res;
    if (k > start) out = this.src.slice(this.t[start].start, this.t[k].start) + out;
    return [nxt, out];
  }

  expression(k, j) {
    const first = this.unary(k, j);
    if (first === null) return null;
    let [nxt, text] = first;
    // '' opérande de || reste '' (ORA_CONCAT rend NULL pour un résultat vide) : Oracle garde CHAR à
    // c || '' (comparaison complétée par des blancs), pas à c || NULL (rewriteBlankPadded).
    const empty = (a, b) => b === a + 1 && /^[Nn]?''$/.test(this.t[a].text);
    let items = [text], ops = [], raw = [empty(k, nxt) ? "''" : null];
    while (nxt < j && this.isOp(nxt, "||", "*", "/", "%", "+", "-")) {
      const right = this.unary(nxt + 1, j);
      if (right === null) break;
      ops.push([this.t[nxt].text, this.gap(nxt - 1, nxt), this.gap(nxt, nxt + 1)]);
      items.push(right[1]);
      raw.push(empty(nxt + 1, right[0]) ? "''" : null);
      nxt = right[0];
    }
    // Opérandes '' gardés pour || seulement (ailleurs, '' vaut NULL).
    items = items.map((x, i) => (raw[i] && (ops[i - 1]?.[0] === "||" || ops[i]?.[0] === "||") ? raw[i] : x));
    for (const level of LEVELS) {
      const merged = [items[0]], kept = [];
      ops.forEach(([op, g1, g2], i) => {
        const item = items[i + 1];
        if (level.includes(op)) {
          const left = merged[merged.length - 1];
          const call = op in WRAP ? `${WRAP[op]}(${left}, ${item})` : `${left}${g1}${op}${g2}${item}`;
          // 2 * INTERVAL '1' MONTH reste un intervalle, pas un nombre.
          const interval = [left, item].some((x) => INTERVAL.test(x));
          merged[merged.length - 1] = op === "*" && !interval ? numeric(call) : call;
        } else {
          kept.push([op, g1, g2]);
          merged.push(item);
        }
      });
      items = merged; ops = kept;
    }
    return [nxt, items[0]];
  }

  // Clauses
  orderBy(k, j) {
    let end = k + 2, depth = 0;
    while (end < j) {
      if (this.isOp(end, "(")) depth++;
      else if (this.isOp(end, ")")) {
        if (depth === 0) break;
        depth--;
      } else if (depth === 0 && (this.isOp(end, ";") || this.isWord(end,
          "LIMIT", "OFFSET", "FETCH", "UNION", "EXCEPT", "INTERSECT", "MINUS", "ROWS", "RANGE", "GROUPS"))) {
        break;
      }
      end++;
    }
    if (end === k + 2) return null;
    let out = this.t[k].text + this.gap(k, k + 1) + this.t[k + 1].text + this.gap(k + 1, k + 2);
    const parts = this.splitTop(k + 2, end);
    for (let idx = 0; idx < parts.length; idx++) {
      const [a, b] = parts[idx];
      if (a === b) return null;
      let text = this.transform(a, b);
      let d = 0, hasNulls = false;
      for (let m = a; m < b; m++) {
        d += (this.isOp(m, "(") ? 1 : 0) - (this.isOp(m, ")") ? 1 : 0);
        hasNulls = hasNulls || (d === 0 && this.isWord(m, "NULLS"));
      }
      if (!hasNulls) text += this.isWord(b - 1, "DESC") ? " NULLS FIRST" : " NULLS LAST";
      out += text;
      if (idx < parts.length - 1) out += this.gap(b - 1, b) + "," + this.gap(b, parts[idx + 1][0]);
    }
    return [end, out];
  }

  fetch(k, j) {
    if (!(this.isWord(k, "FETCH") && this.isWord(k + 1, "FIRST", "NEXT"))) return null;
    let p = k + 2, count;
    if (this.isWord(p, "ROW", "ROWS")) {
      count = "1"; p += 1;
    } else {
      const res = this.expression(p, j);
      if (res === null || !this.isWord(res[0], "ROW", "ROWS")) return null;
      count = res[1]; p = res[0] + 1;
    }
    if (!this.isWord(p, "ONLY")) return null;
    return [p + 1, count];
  }

  // Conversion qu'Oracle impose à l'autre opérande d'une comparaison avec [k, nxt) : date
  // (TO_DATE(…), SYSDATE, DATE '…') ou nombre littéral ; null pour toute autre expression.
  conversion(k, nxt) {
    if (this.isWord(k, ...CLOCK)) return nxt === k + 1 ? "ORA_AS_DATE" : null;
    if (this.isWord(k, "DATE")) return nxt === k + 2 && this.t[k + 1].kind === "str" ? "ORA_AS_DATE" : null;
    if (this.isWord(k, "TO_DATE")) {
      return this.isOp(k + 1, "(") && this.matchParen(k + 1, nxt) === nxt - 1 ? "ORA_AS_DATE" : null;
    }
    const n = this.isOp(k, "+", "-") ? k + 1 : k;
    return nxt === n + 1 && this.t[n].kind === "num" ? "ORA_AS_NUM" : null;
  }

  // Conversion imposée à [k, nxt) par l'opérande situé à sa droite (comparaison ou BETWEEN).
  conversionFromRight(k, nxt, j) {
    let m = nxt;
    if (!this.isOp(m, ...COMPARISONS)) {
      if (this.isWord(m, "NOT")) m++;
      if (!this.isWord(m, "BETWEEN")) return null;
    }
    m++;
    if (m >= j || !(this.t[m].kind === "num" || this.isOp(m, "+", "-") ||
        this.isWord(m, "TO_DATE", "SYSDATE", "DATE"))) return null;
    const right = this.expression(m, j);
    return right === null ? null : this.conversion(m, right[0]);
  }

  // Texte littéral en k qui ressemble à une heure ('18', '18:00', '18h30') et comparé à une
  // expression : texte traduit de celle-ci, sinon null.
  hourOperand(k, j, prevText) {
    if (this.t[k].kind !== "str" || !HOUR_LITERAL.test(this.t[k].text)) return null;
    if (prevText !== null && (this.isOp(k - 1, ...COMPARISONS) || this.isWord(k - 1, "BETWEEN"))) return prevText;
    if (!this.isOp(k + 1, ...COMPARISONS) || k + 2 >= j) return null;
    const right = this.expression(k + 2, j);
    return right === null ? null : right[1];
  }

  // « x [NOT] LIKE … » et « x [NOT] IN ('18:00', …) » : x, s'il est une date, est converti en
  // texte (LIKE) ou refusé (IN). Renvoie la traduction de x, ou null si rien n'est à changer.
  textOperand(k, nxt, text) {
    if (this.isWord(k, "ORA_DATE_TEXT", "ORA_NOT_DATE")) return null;
    const m = this.isWord(nxt, "NOT") ? nxt + 1 : nxt;
    if (this.isWord(m, "LIKE")) return `ORA_DATE_TEXT(${text})`;
    if (!this.isWord(m, "IN") || !this.isOp(m + 1, "(")) return null;
    const close = this.matchParen(m + 1, this.t.length);
    if (close === null) return null;
    // Que des heures avec séparateur : un texte numérique ('18') doit garder la conversion de SQLite.
    const items = this.splitTop(m + 2, close);
    const hours = items.every(([a, b]) => b === a + 1 && this.t[a].kind === "str" &&
      HOUR_LITERAL.test(this.t[a].text) && /[:hH]/.test(this.t[a].text));
    return hours ? `ORA_NOT_DATE(${text}, ${this.t[m + 2].text})` : null;
  }

  transform(i, j) {
    const out = [];
    let k = i;
    let prev = null;        // début de l'expression précédente
    let prevText = null;    // et sa traduction
    let assigning = false;  // dans UPDATE … SET : « = » affecte, il ne compare pas
    while (k < j) {
      if (k > i) out.push(this.gap(k - 1, k));
      if (this.isWord(k, "ORDER") && this.isWord(k + 1, "BY")) {
        const res = this.orderBy(k, j);
        if (res !== null) {
          out.push(res[1]);
          k = res[0];
          continue;
        }
      }
      if (this.isWord(k, "OFFSET")) {
        const res = this.expression(k + 1, j);
        if (res !== null && this.isWord(res[0], "ROW", "ROWS")) {
          const fetched = this.fetch(res[0] + 1, j);
          if (fetched !== null) {
            out.push(`LIMIT ${fetched[1]} OFFSET ${res[1]}`);
            k = fetched[0];
          } else {
            out.push(`LIMIT -1 OFFSET ${res[1]}`);
            k = res[0] + 1;
          }
          continue;
        }
      }
      const fetched = this.fetch(k, j);
      if (fetched !== null) {
        out.push(`LIMIT ${fetched[1]}`);
        k = fetched[0];
        continue;
      }
      const res = this.expression(k, j);
      // ROWS 2 * 1 PRECEDING : SQLite refuse un appel de fonction, la constante reste telle quelle.
      if (res !== null && this.isWord(res[0], "PRECEDING", "FOLLOWING") &&
          this.t.slice(k, res[0]).every(({ kind }) => kind === "num" || kind === "op")) {
        res[1] = this.src.slice(this.t[k].start, this.t[res[0] - 1].end);
      }
      if (res === null) {
        if (this.isWord(k, "SET")) assigning = true;
        else if (this.isWord(k, "WHERE") || this.isOp(k, ";")) assigning = false;
        out.push(this.isWord(k, "MINUS") ? "EXCEPT" : this.t[k].text);
        k++;
      } else {
        let convert = null;
        if (!assigning && this.conversion(k, res[0]) === null && !this.isWord(k, "ORA_AS_NUM", "ORA_AS_DATE")) {
          convert = this.conversionFromRight(k, res[0], j);
          if (convert === null && prev !== null && this.isOp(k - 1, ...COMPARISONS)) convert = this.conversion(prev, k - 1);
        }
        const other = !assigning && res[0] === k + 1 ? this.hourOperand(k, j, prevText) : null;
        if (other !== null) out.push(`ORA_HOUR_TEXT(${res[1]}, ${other})`);
        else out.push(convert ? `${convert}(${res[1]})` : this.textOperand(k, res[0], res[1]) ?? res[1]);
        prevText = res[1];
        prev = k;
        k = res[0];
      }
    }
    return out.join("");
  }

  run() {
    if (this.t.length === 0) return this.src;
    const body = this.transform(0, this.t.length);
    return this.src.slice(0, this.t[0].start) + body + this.src.slice(this.t[this.t.length - 1].end);
  }
}
// Opérateurs et pseudo-colonnes propres aux requêtes hiérarchiques, avec LEVEL (isLevel).
// Fonctions dont un argument facultatif écrit NULL rend NULL : sa place (voir given).
const GIVEN_ARGS = { SUBSTR: 2, ROUND: 1, TRUNC: 1, TO_CHAR: 1, TO_DATE: 1 };
const CLOCK = ["SYSDATE", "SYSTIMESTAMP", "CURRENT_DATE", "CURRENT_TIMESTAMP", "LOCALTIMESTAMP"];

export function rewriteOracleSyntax(sql) {
  return new Rewriter(sql).run();
}

// Étapes de la traduction, dans l'ordre : chacune reçoit le texte rendu par la précédente et le
// laisse tel quel s'il n'y a rien à récrire.
// views : noms des vues de la base (Set, en majuscules), pour CONNECT BY : une vue n'a pas de rowid ; null si inconnus.
const steps = (views) => [
  joinOperators,              // ^=, « > = »… → opérateurs que SQLite lit
  // Écritures qu'Oracle admet et que SQLite ne lit pas
  rewriteDoubledParens,       // ((SELECT …)) → (SELECT …)
  rewriteNullTreatment,       // IGNORE NULLS, FROM FIRST : avant les clauses, FROM FIRST n'en est pas une
  quoteAliasWords,            // alias LIMIT, FIRST… → [LIMIT]
  rewriteNestedJoins,         // a JOIN b JOIN c ON x ON y → a JOIN (b JOIN c ON x) ON y
  rewriteCommaJoins,
  rewriteClauseOrder,         // HAVING avant GROUP BY…
  // Regroupements, récursion, fenêtres
  unwrapGroupBy,              // GROUP BY (a, b) → GROUP BY a, b
  rewriteGrouping,            // ROLLUP, CUBE, GROUPING SETS
  rewriteRecursive,
  rewriteAnalytic,
  rewriteDropPrefixed,        // DROP … IF EXISTS S.T → sans effet
  // Sous-requêtes
  rewriteQueryMembers,        // (SELECT …) UNION (SELECT …) : avant les quantificateurs et la hiérarchie
  rewriteScalarSubqueries,    // garde d'ORA-01427
  rewriteQuantifiers,         // ALL, ANY, SOME
  (sql) => rewriteHierarchical(sql, views),   // CONNECT BY → WITH RECURSIVE
  rewriteNestedAggregates,    // MAX(COUNT(*))
  // Expressions : opérateurs, fonctions, dates, '' → NULL, ORDER BY, FETCH
  rewriteOracleSyntax,
];

export function translateOracle(sql, { views = null } = {}) {
  return steps(views).reduce((text, step) => step(text), sql);
}

// Alias de colonne ou de table et noms de WITH qu'Oracle admet mais qui sont des mots-clés de
// SQLite (LIMIT, WINDOW, FIRST… : ALIAS_WORDS) : écrits [MOT] pour SQLite, à leur déclaration et
// là où ils sont cités (ORDER BY alias, alias.colonne, FROM nom du WITH). Les en-têtes viennent
// du texte de l'étudiant.
function quoteAliasWords(sql) {
  const r = new SqlReader(sql);
  const t = r.t;
  const word = (m) => r.word(m);
  if (!t.some((_, m) => ALIAS_WORDS.has(word(m)))) return sql;
  const q = r.reading();
  const marks = new Set();
  const ctes = new Set();
  for (const c of q.ctes) {
    if (ALIAS_WORDS.has(word(c.name))) { marks.add(c.name); ctes.add(word(c.name)); }
  }
  for (const sel of q.selects) {
    const columns = new Set(), tables = new Set();
    for (const [, e, alias] of sel.items) {
      if (!alias) continue;
      const m = r.isWord(e, "AS") ? e + 1 : e;
      if (ALIAS_WORDS.has(word(m))) { marks.add(m); columns.add(word(m)); }
    }
    for (const item of sel.from) {
      if (item.alias !== null && ALIAS_WORDS.has(word(item.alias))) { marks.add(item.alias); tables.add(word(item.alias)); }
      if (item.table !== null && item.schema === null && ctes.has(word(item.table))) {
        marks.add(item.table);
        if (item.alias === null) tables.add(word(item.table));
      }
    }
    for (let m = sel.k; m < sel.end; m++) {
      if (tables.has(word(m)) && r.isOp(m + 1, ".")) marks.add(m);
    }
    const order = sel.region("ORDER", 2);
    if (order && columns.size) {
      for (const [s, e] of r.splitTop(...order)) if (columns.has(word(s)) && (e - s === 1 || r.isWord(s + 1, "ASC", "DESC", "NULLS"))) marks.add(s);
    }
  }
  if (!marks.size) return sql;
  let out = "", at = 0;
  for (const m of [...marks].sort((a, b) => a - b)) {
    out += sql.slice(at, t[m].start) + `[${word(m)}]`;
    at = t[m].end;
  }
  return out + sql.slice(at);
}

// DROP TABLE|VIEW IF EXISTS S.T : la page n'a pas d'autre schéma, Oracle ne fait rien.
// L'instruction (avec CASCADE CONSTRAINTS, et PURGE pour une table) devient une instruction
// sans effet ni résultat : aucun DROP n'atteint SQLite, où main.T supprimerait T (main est son
// schéma) et "S.T" un objet ainsi nommé ; en dernière position, comme un DROP, rien ne
// s'affiche. Une suite invalide est laissée telle quelle : SQLite la refuse.
const NO_OP = 'SAVEPOINT "ora-noop"; RELEASE "ora-noop"';
function rewriteDropPrefixed(sql) {
  const r = new SqlReader(sql);
  const t = r.t;
  const up = (m) => (m < t.length && t[m].kind === "id" ? t[m].upper : "");
  const isName = (m) => m < t.length && (t[m].kind === "id" || t[m].kind === "qid");
  let out = "";
  let last = 0;
  for (let m = 0; m < t.length; m++) {
    if (up(m) !== "DROP" || !(m === 0 || r.isOp(m - 1, ";")) || !["TABLE", "VIEW"].includes(up(m + 1)) ||
        up(m + 2) !== "IF" || up(m + 3) !== "EXISTS" || !isName(m + 4) || !r.isOp(m + 5, ".") ||
        !isName(m + 6)) continue;
    let e = m + 7;
    if (up(e) === "CASCADE" && up(e + 1) === "CONSTRAINTS") e += 2;
    if (up(m + 1) === "TABLE" && up(e) === "PURGE") e++;
    if (e < t.length && !r.isOp(e, ";")) continue;
    out += sql.slice(last, t[m].start) + NO_OP;
    last = t[e - 1].end;
    m = e - 1;
  }
  return out + sql.slice(last);
}
