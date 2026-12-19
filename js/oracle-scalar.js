// oracle-scalar.js - sous-requêtes scalaires : ORA-01427 quand elles rendent plusieurs lignes.

import { AGGREGATES } from "./oracle-functions.js";
import { SqlReader } from "./query-reading.js";
import { KEYWORDS } from "./sql-tokens.js";

// Oracle refuse une sous-requête qui renvoie plusieurs lignes là où une seule valeur est
// attendue (comparaison, opérande, élément du SELECT, argument de fonction, SET, VALUES) ;
// SQLite garde la première ligne. Chacune devient
//   (WITH [ora-01427 #N]([ora-01427]) AS (<sous-requête>)
//    SELECT [ora-01427] FROM [ora-01427 #N] WHERE ORA_SINGLE((SELECT COUNT(*) FROM [ora-01427 #N])))
// ORA_SINGLE lève ORA-01427 au-delà d'une ligne ; sans ligne, la valeur est NULL, comme sous Oracle.
// La valeur reste la colonne elle-même : son affinité est conservée (une fonction la perdrait, et
// « texte = nombre » changerait de résultat). La liste de colonnes du CTE évite de toucher au
// SELECT de l'étudiant (alias, UNION, WITH) ; si la requête contient déjà « ora-01427 # » (casse
// ignorée), le nom prend un suffixe (ora-01427_ #N…) pour ne masquer aucun CTE de l'étudiant.
// Une sous-requête de plusieurs colonnes, ou comparée à une liste (a, b) (virgule au premier
// niveau, pas un appel de fonction), n'est pas enveloppée : SET (a, b) = (SELECT a, b …) ; dans
// une condition (WHERE, HAVING, ON), (a, b) = | <> | != (<sous-requête>) devient
//   ((a, b) = (<sous-requête>) AND ORA_SINGLE((SELECT COUNT(*) FROM (<sous-requête>))))
// (même valeur de vérité, NULL compris) et lève aussi ORA-01427 au-delà d'une ligne ; SQLite
// refuse une sous-requête enveloppée (WITH, FROM) dans la comparaison du WHERE d'un UPDATE ou
// d'un DELETE. Une sous-requête qui en contient une autre n'est pas contrôlée.
// Une sous-requête qui ne renvoie qu'une ligne par construction (un seul agrégat, sans
// GROUP BY ni opérateur ensembliste) n'est pas enveloppée.

const SCALAR_OPS = ["=", "<>", "!=", "<", "<=", ">", ">=", "+", "-", "*", "/", "||", "%"];
// Mots qui précèdent une valeur (BETWEEN … AND …, CASE (…) WHEN, ORDER BY (…)) ou la suivent.
const SCALAR_BEFORE = ["SELECT", "DISTINCT", "THEN", "ELSE", "WHEN", "CASE", "BETWEEN", "AND", "OR", "NOT", "BY", "HAVING", "WHERE", "ON"];
const SCALAR_AFTER = ["IS", "BETWEEN", "IN", "NOT", "LIKE", "WHEN", "THEN", "ELSE", "END", "AND", "OR"];
const CTE = "[ora-01427";
const NOT_SCALAR = ["IN", "EXISTS", "ANY", "ALL", "SOME", "FROM", "JOIN", "AS", "UNION", "INTERSECT",
  "MINUS", "EXCEPT", "INTO", "TABLE", "VIEW", "LATERAL", "USING"];
export const SINGLE_ROW_ERROR = "ORA-01427: single-row subquery returns more than one row - la sous-requête " +
  "doit renvoyer au plus une ligne ici (comparaison par =, <, >…, ou valeur d'une colonne) : pour comparer à " +
  "plusieurs valeurs, utilisez IN (ou = ANY, > ALL…) ; sinon, restreignez-la (condition plus précise, agrégat)";

class Scalar extends SqlReader {
  // Une seule ligne par construction : requête d'agrégat sans GROUP BY ni opérateur ensembliste
  // (SELECT MAX(x) …, SELECT CASE WHEN COUNT(*) = 0 … END … : checkOracle refuse déjà une colonne
  // non agrégée à côté d'un agrégat).
  singleRow(a, b) {
    // WITH … AS (…)[, …] SELECT … : on juge le SELECT final (comparaison quantifiée réécrite
    // par sql-quantifiers.js en WITH q_(q_) AS (…) SELECT CASE … MAX(q_) … FROM q_).
    if (this.word(a) === "WITH") {
      let m = a + 1;
      if (this.word(m) === "RECURSIVE") m++;
      for (;;) {
        m++;                                              // nom
        if (this.isOp(m, "(")) {                          // liste de colonnes
          m = this.matchParen(m, b);
          if (m === null) return false;
          m++;
        }
        if (this.word(m) !== "AS" || !this.isOp(m + 1, "(")) return false;
        m = this.matchParen(m + 1, b);
        if (m === null) return false;
        m++;
        if (!this.isOp(m, ",")) break;
        m++;
      }
      a = m;
    }
    if (this.word(a) !== "SELECT") return false;
    const sel = this.selectAt(a);
    if (sel.end < b || "GROUP" in sel.clauses || "CONNECT" in sel.clauses) return false;
    const from = sel.clauses.FROM ?? b;
    // Un agrégat dans la liste du SELECT, hors sous-requête.
    const nested = [];
    for (let m = a + 1; m < from; m++) {
      if (this.isOp(m, "(")) nested.push(["SELECT", "WITH"].includes(this.word(m + 1)));
      else if (this.isOp(m, ")")) nested.pop();
      else if (!nested.includes(true) && AGGREGATES.has(this.word(m) ?? "") && this.isOp(m + 1, "(") &&
               !this.isWord(this.matchParen(m + 1, from) + 1, "OVER")) return true;
    }
    return false;
  }

  // (a, b) : liste de valeurs entre parenthèses (virgule au premier niveau), ni appel de fonction,
  // ni sous-requête (FROM t, u ; ORDER BY a, b).
  tuple(open, close) {
    if (open === null || close === null || ["SELECT", "WITH"].includes(this.word(open + 1))) return false;
    const before = open > 0 ? this.t[open - 1] : null;
    if (before !== null && before.kind === "id" && !KEYWORDS.has(before.upper)) return false;
    let depth = 0;
    for (let m = open + 1; m < close; m++) {
      if (this.isOp(m, "(")) depth++;
      else if (this.isOp(m, ")")) depth--;
      else if (depth === 0 && this.isOp(m, ",")) return true;
    }
    return false;
  }

  // Nombre de colonnes du SELECT d'une sous-requête simple (a .. b), 1 si inconnu.
  columns(a, b) {
    if (this.word(a) !== "SELECT") return 1;
    const sel = this.selectAt(a);
    return this.splitTop(a + 1, sel.clauses.FROM ?? sel.end).length;
  }

  rewrite() {
    const t = this.t;
    const inserts = [];
    // Nom des CTE générés : absent du texte de l'étudiant (SQLite ignore la casse des noms).
    const lower = this.src.toLowerCase();
    let tag = "ora-01427";
    while (lower.includes(`${tag} #`)) tag += "_";
    const stack = [{ clause: null, call: false }];
    let n = 0;
    for (let k = 0; k < t.length; k++) {
      const top = stack[stack.length - 1];
      const w = this.word(k);
      if (["SELECT", "SET", "VALUES", "WHERE", "HAVING", "ON", "FROM", "ORDER", "GROUP"].includes(w)) top.clause = w;
      if (this.isOp(k, ")")) {
        if (stack.length > 1) stack.pop();
        continue;
      }
      if (!this.isOp(k, "(")) continue;
      const prev = k > 0 ? t[k - 1] : null;
      const prevWord = this.word(k - 1);
      const call = prev !== null && prev.kind === "id" && !KEYWORDS.has(prevWord) && !NOT_SCALAR.includes(prevWord);
      // Position d'argument de TRIM : après son FROM ou son mode, ou dans une parenthèse de
      // groupement qui y figure (FROM ((SELECT …))) ; la sous-requête y est une valeur.
      const trimArg = (top.trim && ["FROM", "LEADING", "TRAILING", "BOTH"].includes(prevWord)) ||
        (top.trimArg && this.isOp(k - 1, "("));
      stack.push({ clause: top.clause, call, trim: prevWord === "TRIM" && this.trimCall(k - 1), trimArg });
      if (!["SELECT", "WITH"].includes(this.word(k + 1))) continue;
      if (this.word(k + 1) === "WITH" && (t[k + 2]?.text ?? "").startsWith(CTE)) continue;   // déjà enveloppée
      const close = this.matchParen(k, t.length);
      if (close === null || prev === null) continue;
      // SELECT ALL (…) est un élément du SELECT ; UNION ALL (…), > ALL (…) ne le sont pas.
      const selectAll = prevWord === "ALL" && this.word(k - 2) === "SELECT";
      if (NOT_SCALAR.includes(prevWord) && !selectAll && !trimArg) continue;
      // (a, b) = (SELECT a, b …) : plusieurs colonnes ; enveloppée dans une condition.
      const tupleBefore = this.isOp(k - 1, "=", "<>", "!=") && this.isOp(k - 2, ")") && this.tuple(this.openOf(k - 2), k - 2);
      const tupleAfter = this.isOp(close + 1, "=", "<>", "!=") && this.isOp(close + 2, "(") &&
        this.tuple(close + 2, this.matchParen(close + 2, t.length));
      if (tupleBefore || tupleAfter) {
        if (!["WHERE", "HAVING", "ON"].includes(top.clause) || this.singleRow(k + 1, close)) continue;
        let nested = false;
        for (let m = k + 1; m < close && !nested; m++) nested = this.isOp(m, "(") && ["SELECT", "WITH"].includes(this.word(m + 1));
        const start = tupleBefore ? this.openOf(k - 2) : k;
        const end = tupleBefore ? close : this.matchParen(close + 2, t.length);
        if (nested || start === null || end === null ||
            (this.word(end + 1) === "AND" && this.word(end + 2) === "ORA_SINGLE")) continue;   // déjà contrôlée
        const sub = this.src.slice(t[k].start, t[close].end);
        inserts.push([t[start].start, "("]);
        inserts.push([t[end].end, ` AND ORA_SINGLE((SELECT COUNT(*) FROM ${sub})))`]);
        continue;
      }
      if (this.columns(k + 1, close) > 1) continue;
      const next = close + 1 < t.length ? t[close + 1] : null;
      const opBefore = prev.kind === "op" && SCALAR_OPS.includes(prev.text);
      const opAfter = next !== null && ((next.kind === "op" && SCALAR_OPS.includes(next.text)) ||
        SCALAR_AFTER.includes(this.word(close + 1)));
      const inList = SCALAR_BEFORE.includes(prevWord) || selectAll || trimArg ||
        (this.isOp(k - 1, ",", "(") && (top.call || ["SELECT", "SET", "VALUES", "ORDER"].includes(top.clause)));
      if (!(opBefore || opAfter || inList)) continue;
      if (this.singleRow(k + 1, close)) continue;
      n++;
      const cte = `[${tag} #${n}]`;
      inserts.push([t[k].end, `WITH ${cte}([ora-01427]) AS (`]);
      inserts.push([t[close].start, `) SELECT [ora-01427] FROM ${cte} WHERE ORA_SINGLE((SELECT COUNT(*) FROM ${cte}))`]);
    }
    let out = this.src;
    for (const [pos, text] of inserts.sort((x, y) => y[0] - x[0])) out = out.slice(0, pos) + text + out.slice(pos);
    return out;
  }
}

export function rewriteScalarSubqueries(sql) {
  return /\(/.test(sql) && /\b(SELECT|WITH)\b/i.test(sql) ? new Scalar(sql).rewrite() : sql;
}

// En-tête d'une colonne calculée : SQLite le tire du texte exécuté ; on y retire l'enveloppe
// pour montrer la sous-requête écrite par l'étudiant.
const SCALAR_HEAD = /WITH \[ora-01427_* #\d+\]\(\[ora-01427\]\) AS \(|\) SELECT \[ora-01427\] FROM \[ora-01427_* #\d+\] WHERE ORA_SINGLE\(\(SELECT COUNT\(\*\) FROM \[ora-01427_* #\d+\]\)\)/g;
export function scalarHeader(name) {
  return name.includes(CTE) ? name.replace(SCALAR_HEAD, "") : name;
}

// Message d'erreur de SQLite → celui de la requête écrite, sans le nom de l'enveloppe (il peut
// venir du SQL d'une vue, traduit à sa création). written : texte de l'étudiant ; un nom qu'il y
// a écrit lui-même (CTE "ora-01427 #1") reste cité.
// (Limite : si l'étudiant écrit le nom même de l'enveloppe d'une vue qu'il lit, un message venu de
// cette vue le cite tel quel.)
const SCALAR_NAME = /\[?(ora-01427_* #\d+)\]?/g;
export function scalarMessage(message, written = "") {
  if (!message.includes("ora-01427")) return message;
  const own = (name) => (written ?? "").toLowerCase().includes(name);
  const m = /^table (ora-01427_* #\d+) has (\d+) values for 1 columns$/.exec(message);
  if (m && !own(m[1])) return `sub-select returns ${m[2]} columns - expected 1`;
  return message.replace(SCALAR_NAME, (all, name) => (own(name) ? all : "subquery"));
}
