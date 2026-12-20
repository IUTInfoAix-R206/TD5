// oracle-checks.js - contrôles stricts : ce qu'Oracle refuse et que SQLite accepterait.
//
// checkOracle(sql) rend le message d'Oracle (ORA-… et son explication), ou null. Appelé avant
// l'exécution, sur le texte de l'étudiant.

import { checkAggregates, groupFunctionNotAllowed } from "./oracle-aggregates.js";
import { checkWindows, withoutNullTreatment } from "./oracle-analytic.js";
import { checkClauses, checkWithPlace } from "./oracle-clauses.js";
import { RESERVED, AGGREGATES, functionError } from "./oracle-functions.js";
import { emptyGrouping, flattenGrouping, unwrapGroupBy } from "./oracle-grouping.js";
import { checkJoins } from "./oracle-joins.js";
import { checkNames } from "./oracle-names.js";
import { checkRecursive } from "./oracle-recursive.js";
import { checkSyntax } from "./oracle-syntax.js";
export { doubledSign } from "./oracle-syntax.js";
import { checkTypes, FOREIGN } from "./oracle-types.js";
import { SqlReader } from "./query-reading.js";
import { KEYWORDS, joinOperators } from "./sql-tokens.js";

export const SET_OPS = ["UNION", "INTERSECT", "EXCEPT", "MINUS"];
// Types et mots suivis d'une parenthèse sans être des appels de fonction (functionCalls).
const TYPE_NAMES = new Set(`NUMBER NUMERIC DECIMAL DEC INTEGER INT SMALLINT FLOAT REAL DOUBLE
  BINARY_DOUBLE BINARY_FLOAT VARCHAR2 VARCHAR NVARCHAR2 CHAR NCHAR RAW TIMESTAMP INTERVAL UROWID ROWID`.split(/\s+/));
const NOT_CALLS = new Set(["MODIFY", "KEEP", "PIVOT", "UNPIVOT", "LATERAL", "RENAME", "CYCLE", "SEARCH",
  "CASE", "ROLLUP", "CUBE", "SETS", "IDENTITY", "STORAGE", "NOCYCLE", "APPLY", "SAMPLE", "MEASURES",
  "DIMENSION", "RULES", "MATCH_RECOGNIZE", "VARYING", "LEADING", "TRAILING", "BOTH",
  // Requêtes hiérarchiques : leur contrôle propre donne un message plus précis.
  "SYS_CONNECT_BY_PATH", "CONNECT_BY_ROOT"]);
// Mots réservés qui ouvrent ou relient des clauses : jamais pris pour un nom mal choisi.
const STRUCTURE_WORDS = new Set(["FROM", "WHERE", "GROUP", "ORDER", "HAVING", "UNION", "INTERSECT",
  "MINUS", "EXCEPT", "CONNECT", "START", "FOR", "INTO"]);
const TIME_UNITS = new Set(["YEAR", "MONTH", "DAY", "HOUR", "MINUTE", "SECOND"]);
export const EXTRACT_FIELDS = ["YEAR", "MONTH", "DAY", "HOUR", "MINUTE", "SECOND"];

export const CONSTANTS = new Set(`
  NULL TRUE FALSE SYSDATE SYSTIMESTAMP CURRENT_DATE CURRENT_TIMESTAMP USER LEVEL ROWNUM
  LEADING TRAILING BOTH INTERVAL LOCALTIMESTAMP DBTIMEZONE SESSIONTIMEZONE
`.split(/\s+/).filter(Boolean));
// Pseudo-colonnes : jamais une colonne inconnue (unknownColumn).
const PSEUDO_COLUMNS = new Set([...CONSTANTS, "ROWID", "UID", "CONNECT_BY_ISLEAF", "CONNECT_BY_ISCYCLE", "ORA_ROWSCN"]);
export const HIER_OPS = ["PRIOR", "CONNECT_BY_ROOT", "CONNECT_BY_ISLEAF", "CONNECT_BY_ISCYCLE", "SYS_CONNECT_BY_PATH"];
// Date et heure courantes : toutes l'heure locale à la seconde (SYSTIMESTAMP sans fraction ni fuseau).
// Deux colonnes peuvent-elles venir de la même relation (null : relation inconnue) ?
const sameRelation = (a, b) => a === null || a === undefined || b === null || b === undefined || a === b;
const ORA_00979 = (name, where) => `ORA-00979: "${name}": must appear in the GROUP BY clause or be used in an ` +
  `aggregate function - ${where}`;

export class Checker extends SqlReader {
  text(a, b) {
    return b > a ? this.src.slice(this.t[a].start, this.t[b - 1].end) : "";
  }

  // Texte de [a, b) où f(m, b) remplace les jetons qu'il reconnaît : [suivant, texte], ou null.
  replace(a, b, f) {
    let out = "";
    for (let m = a; m < b;) {
      if (m > a) out += this.gap(m - 1, m);
      const r = f(m, b);
      if (r) [m, out] = [r[0], out + r[1]];
      else out += this.t[m++].text;
    }
    return out;
  }

  // Appels d'agrégat de [a, b), hors sous-requêtes et hors fonctions de fenêtrage (dont les
  // arguments sont lus) : [{ k, close, inner }], inner = ceux de leurs arguments.
  aggregateCalls(a, b) {
    const out = [];
    for (let m = a; m < b; m++) {
      if (this.isOp(m, "(") && this.isSubquery(m)) {
        m = this.matchParen(m, b) ?? b;
        continue;
      }
      if (this.t[m].kind !== "id" || !AGGREGATES.has(this.t[m].upper) || !this.isOp(m + 1, "(")) continue;
      const close = this.matchParen(m + 1, b);
      if (close === null) break;
      if (this.isWord(close + 1, "OVER")) continue;
      out.push({ k: m, close, inner: this.aggregateCalls(m + 2, close) });
      m = close;
    }
    return out;
  }

  // Le bloc SELECT agrège-t-il des agrégats (MAX(COUNT(*))) dans sa liste ou son ORDER BY ?
  // Dans ORDER BY, Oracle 23ai en fait aussi une requête d'une ligne (COUNT(*) y compte les groupes).
  nestedAggregates(sel) {
    const order = "ORDER" in sel.clauses && !this.isWord(sel.clauses.ORDER + 1, "SIBLINGS") ? [sel.region("ORDER", 2)] : [];
    return [...sel.items, ...order].some(([s, e]) => this.aggregateCalls(s, e).some((c) => c.inner.length > 0));
  }

  // bare : sans les qualificatifs de table (e.chef + 1 et chef + 1 ont alors le même texte).
  norm(a, b, bare = false) {
    let s = "";
    for (let m = a; m < b; m++) {
      if (bare && m + 2 < b && ["id", "qid"].includes(this.t[m].kind) && this.isOp(m + 1, ".")) { m++; continue; }
      s += this.t[m].kind === "str" ? this.t[m].text : this.t[m].upper;
    }
    return s;
  }

  // Pseudo-colonne LEVEL (ni appel de fonction, ni nom qualifié).
  isLevel(m) {
    return this.isWord(m, "LEVEL") && !this.isOp(m + 1, "(") && !(m > 0 && this.isOp(m - 1, "."));
  }

  // Requête hiérarchique incomplète : LEVEL, PRIOR, CONNECT_BY_… ou START WITH dans un bloc
  // SELECT sans CONNECT BY (ORA-01788) ; PRIOR dans START WITH (ORA-00976) ;
  // CONNECT_BY_ISCYCLE sans NOCYCLE (ORA-30930).
  hierarchyClauses() {
    const reading = this.reading();
    for (const sel of reading.selects) {
      const order = this.hierarchyOrder(sel);
      if (order) return order;
      const connect = "CONNECT" in sel.clauses, start = sel.region("START", 2);
      for (let m = sel.k + 1; m < sel.end; m++) {
        if (reading.selectOf(m) !== sel) continue;
        const word = this.isLevel(m) || this.isWord(m, ...HIER_OPS) ? this.t[m].upper : null;
        if (connect) {
          if (word === "PRIOR" && start && start[0] <= m && m < start[1]) {
            return "ORA-00976: Specified pseudocolumn or operator not allowed here. - PRIOR désigne la " +
              "ligne parent : il s'emploie dans CONNECT BY (ou la liste du SELECT), pas dans START WITH, " +
              "qui choisit les racines.";
          }
          if (word === "CONNECT_BY_ISCYCLE" && !this.isWord(sel.connects.at(-1) + 2, "NOCYCLE")) {
            return "ORA-30930: NOCYCLE keyword is required with CONNECT_BY_ISCYCLE pseudocolumn. - écrivez " +
              "CONNECT BY NOCYCLE … : sans NOCYCLE, une boucle arrête la requête (ORA-01436).";
          }
        } else if (word || (this.isWord(m, "START") && this.isWord(m + 1, "WITH"))) {
          return "ORA-01788: CONNECT BY clause required in this query block - " + (word
            ? `${word} n'existe que dans une requête hiérarchique : ajoutez CONNECT BY à ce bloc SELECT.`
            : "START WITH choisit les racines d'une requête hiérarchique : ajoutez CONNECT BY PRIOR … = …, " +
              "qui relie chaque ligne à son parent.");
        }
      }
    }
    return null;
  }

  // Place de la clause hiérarchique (messages d'Oracle 23ai) : après WHERE, avant ORDER BY et
  // FETCH ; GROUP BY et HAVING peuvent la précéder ou la suivre. START WITH … WHERE … CONNECT BY
  // est lu comme un START WITH seul (ORA-01788). Un WHERE qui suit START WITH et CONNECT BY est
  // cité après le premier mot de ce qui suit le FROM (« '...START' »), sinon comme d'ordinaire.
  hierarchyOrder(sel) {
    const c = { ...sel.clauses };
    if (!("CONNECT" in c) || !this.isWord(c.CONNECT + 1, "BY")) return null;
    // Clauses répétées au premier niveau du bloc (la Lecture ne garde que la première) : un
    // second START WITH est refusé (ORA-01787) ; le dernier WHERE est celui que juge l'ordre.
    const reading = this.reading();
    const own = (word) => {
      const at = [];
      for (let m = sel.k + 1; m < sel.end; m++) if (this.isWord(m, word) && reading.selectOf(m) === sel) at.push(m);
      return at;
    };
    if (own("START").filter((m) => this.isWord(m + 1, "WITH")).length > 1) {
      return "ORA-01787: only one clause allowed per query block - START WITH figure deux fois : " +
        "réunissez les conditions des racines dans un seul START WITH (… OR …).";
    }
    if (sel.connects.length > 1 && sel.connects.some((p) => sel.regionAt(p, 2)[0] >= sel.regionAt(p, 2)[1])) {
      return "ORA-00936: missing expression - CONNECT BY doit être suivi de la condition qui relie une ligne à son parent.";
    }
    if ("WHERE" in c) c.WHERE = own("WHERE").at(-1);
    const hint = " - ordre des clauses d'une requête hiérarchique : SELECT … FROM … WHERE … " +
      "START WITH … CONNECT BY … GROUP BY … HAVING … ORDER BY …";
    const first = Math.min(c.CONNECT, c.START ?? Infinity), last = Math.max(sel.connects.at(-1), c.START ?? -1);
    if (c.WHERE > first) {
      if ("START" in c && c.START < c.WHERE && c.WHERE < c.CONNECT) {
        return "ORA-01788: CONNECT BY clause required in this query block - WHERE sépare START WITH de " +
          "CONNECT BY : placez-le avant START WITH (SELECT … FROM … WHERE … START WITH … CONNECT BY …).";
      }
      if (c.WHERE > last && "START" in c) {
        const lead = Math.min(...["START", "CONNECT", "GROUP", "HAVING"].filter((x) => c[x] < c.WHERE).map((x) => c[x]));
        return "ORA-03048: SQL reserved word 'WHERE' is not syntactically valid following " +
          `'...${this.t[lead].upper}'${hint}`;
      }
      return `${this.notValid(c.WHERE)}${hint}`;
    }
    const tail = Math.min(...["ORDER", "FETCH", "OFFSET"].filter((x) => x in c).map((x) => c[x]));
    if (tail < last) return `${this.notValid([c.CONNECT, c.START].filter((p) => p > tail).sort((a, b) => a - b)[0])}${hint}`;
    return null;
  }

  isSubquery(m) {
    return this.isWord(m + 1, "SELECT", "WITH");
  }

  hasAggregate(a, b) {
    let m = a;
    while (m < b) {
      if (this.isOp(m, "(")) {
        const g = this.matchParen(m, b);
        if (g === null) return false;
        if (!this.isSubquery(m) && this.hasAggregate(m + 1, g)) return true;
        m = g + 1;
        continue;
      }
      if (this.t[m].kind === "id" && AGGREGATES.has(this.t[m].upper) && this.isOp(m + 1, "(")) {
        const g = this.matchParen(m + 1, b);
        if (g !== null && !this.isWord(g + 1, "OVER")) return true;
      }
      m++;
    }
    return false;
  }

  // Nom en m qui n'est pas une référence de colonne : mot-clé, constante, CASE, type après AS
  // (CAST), DATE '…', champ d'EXTRACT, unité d'INTERVAL '…' DAY. Rend le jeton suivant, ou null.
  notColumn(m, b) {
    const { kind, upper: up } = this.t[m];
    if (up === "NULLS" && this.isWord(m + 1, "FIRST", "LAST")) return m + 2;
    if ((kind === "id" && (KEYWORDS.has(up) || CONSTANTS.has(up) || up === "CASE")) || this.isWord(m - 1, "AS")) return m + 1;
    if (["DATE", "TIMESTAMP"].includes(up) && m + 1 < b && this.t[m + 1].kind === "str") return m + 2;
    if (EXTRACT_FIELDS.includes(up) && this.isWord(m + 1, "FROM")) return m + 1;
    if (TIME_UNITS.has(up) && m > 0 && (this.t[m - 1].kind === "str" || this.isWord(m - 1, "TO"))) return m + 1;
    return null;
  }

  // Première colonne de [a, b) hors agrégat et hors GROUP BY, ou null.
  uncovered(a, b, keys, columns) {
    let m = a;
    while (m < b) {
      const part = this.groupedPart(a, m, b, keys);
      if (part !== null) { m = part; continue; }
      const { kind, upper: up } = this.t[m];
      if (this.isOp(m, "(")) {
        const g = this.matchParen(m, b);
        if (g === null) return null;
        if (!this.isSubquery(m) && !this.isKey(keys, m, g + 1)) {
          const found = this.uncovered(m + 1, g, keys, columns);
          if (found) return found;
        }
        m = g + 1;
        continue;
      }
      if (kind === "id" && this.isOp(m + 1, "(") && !KEYWORDS.has(up)) {
        const g = this.matchParen(m + 1, b);
        if (g === null) return null;
        let nxt = g + 1;
        if (this.isWord(nxt, "OVER") && this.isOp(nxt + 1, "(")) {
          // Fonction de fenêtrage : calculée sur les groupes, arguments et fenêtre compris.
          const window = this.matchParen(nxt + 1, b);
          const found = this.uncovered(m + 2, g, keys, columns) ??
            (window !== null ? this.uncovered(nxt + 2, this.frameStart(nxt + 2, window), keys, columns) : null);
          if (found) return found;
          m = (window !== null ? window : g) + 1;
          continue;
        }
        if (!AGGREGATES.has(up) && !this.isKey(keys, m, g + 1)) {
          const found = this.uncovered(m + 2, g, keys, columns);
          if (found) return found;
        }
        m = nxt;
        continue;
      }
      if (kind === "id" || kind === "qid") {
        const skip = this.notColumn(m, b);
        if (skip !== null) {
          m = skip;
          continue;
        }
        let qual = null, name = up, end = m + 1;
        if (this.isOp(m + 1, ".") && m + 2 < b) {
          if (this.isOp(m + 2, "*")) {
            m += 3;
            continue;
          }
          qual = up; name = this.t[m + 2].upper; end = m + 3;
        }
        if (name.startsWith('"')) name = name.slice(1, -1);
        const rel = this.relationOf(keys.scope, qual, name);
        const covered = this.isKey(keys, m, end) || columns.some(([, n, from]) => (n === name && sameRelation(from, rel)) ||
          this.equated(keys.scope, rel, name, from, n));
        if (!covered) return name;
        m = end;
        continue;
      }
      m++;
    }
    return null;
  }

  // Début de la clause ROWS / RANGE / GROUPS d'une fenêtre [a, b[ (b s'il n'y en a pas).
  frameStart(a, b) {
    for (let m = a; m < b; m++) {
      if (this.isOp(m, "(")) m = this.matchParen(m, b) ?? b;
      else if (this.isWord(m, "ROWS", "RANGE", "GROUPS") && this.isWord(m + 1, "BETWEEN", "UNBOUNDED", "CURRENT")) return m;
    }
    return b;
  }

  // FROM de la requête sel, pour savoir de quelle relation vient une colonne : { sel, merged (USING
  // ou NATURAL : colonne commune sans relation propre), equal }. equal : égalités « clé étrangère =
  // clé » du WHERE d'une jointure par virgule, quand la requête ne lit que la clé de la table
  // parente. Oracle élimine alors cette table, et l'une vaut l'autre dans le GROUP BY ; jamais avec
  // JOIN … ON, ni sans clé étrangère, ni si une autre colonne de la table parente est lue.
  groupScope(sel) {
    const scope = { sel, merged: false, equal: [] };
    const frm = sel.region("FROM"), where = sel.region("WHERE");
    let joined = false;
    for (let m = frm ? frm[0] : 0; frm && m < frm[1]; m++) {
      if (this.isWord(m, "USING", "NATURAL")) scope.merged = true;
      if (this.isWord(m, "JOIN")) joined = true;
    }
    const column = (m) => ["id", "qid"].includes(this.t[m]?.kind);
    const bare = (m) => this.t[m].text.replace(/^"|"$/g, "").toUpperCase();
    for (let m = where ? where[0] : 0; where && !joined && m < where[1]; m++) {
      if (!this.isOp(m, "=") || !column(m - 1) || !column(m + 1) || this.isOp(m + 2, "(")) continue;
      const left = this.isOp(m - 2, ".") ? [bare(m - 3), bare(m - 1)] : [null, bare(m - 1)];
      const right = this.isOp(m + 2, ".") ? [bare(m + 1), bare(m + 3)] : [null, bare(m + 1)];
      const a = this.relationOf(scope, ...left), b = this.relationOf(scope, ...right);
      if (a === null || b === null || a === b) continue;
      if (this.parentKey(scope, b, right[1], a, left[1]) || this.parentKey(scope, a, left[1], b, right[1])) {
        scope.equal.push([a, left[1], b, right[1]]);
      }
    }
    return scope;
  }

  // La colonne x de la relation child référence-t-elle la clé y de la relation parent, dont la
  // requête ne lit aucune autre colonne ?
  parentKey(scope, child, x, parent, y) {
    const { sel } = scope;
    const bare = (m) => this.t[m].text.replace(/^"|"$/g, "").toUpperCase();
    const table = (i) => (sel.from[i].table !== null ? bare(sel.from[i].table) : null);
    const foreign = this.schema?.()[FOREIGN]?.();
    if (!foreign) return true;   // clés inconnues : dans le doute, pas de refus
    if (!foreign.some((f) => f.table === table(child) && f.column === x &&
        f.parent === table(parent) && (f.key === null || f.key === y))) return false;
    const [from, to] = sel.region("FROM");
    for (let m = sel.k + 1; m < sel.end; m++) {
      if (m >= from && m < to) continue;
      if (!["id", "qid"].includes(this.t[m].kind) || this.isOp(m - 1, ".") || this.isWord(m - 1, "AS")) continue;
      const qual = this.isOp(m + 1, ".") ? bare(m) : null;
      const name = qual !== null ? (this.isOp(m + 2, "*") ? "*" : bare(m + 2)) : bare(m);
      if (name !== y && this.relationOf(scope, qual, name) === parent) return false;
    }
    return true;
  }

  // Rang dans le FROM de la relation de la colonne q.name (q null : sans qualificatif), null si
  // ce n'est pas sûr (table dérivée, WITH, table absente du schéma, USING, NATURAL).
  relationOf(scope, q, name) {
    if (!scope) return null;
    const bare = (k) => this.t[k].text.replace(/^"|"$/g, "").toUpperCase();
    const from = scope.sel.from;
    if (q !== null) {
      const i = from.findIndex((rel) => (rel.alias !== null ? bare(rel.alias) : rel.table !== null ? bare(rel.table) : null) === q.replace(/^"|"$/g, ""));
      return i < 0 ? null : i;
    }
    if (scope.merged || !this.schema) return null;
    scope.columns ??= (() => {
      const schema = new Map(Object.entries(this.schema() ?? {}).map(([n, cols]) => [n.toUpperCase(), new Set(cols.map((c) => c.toUpperCase()))]));
      const ctes = new Set(this.reading().ctes.map((c) => bare(c.name)));
      return from.map((rel) => (rel.table !== null && rel.schema === null && !ctes.has(bare(rel.table)) ? schema.get(bare(rel.table)) ?? null : null));
    })();
    if (scope.columns.some((c) => c === null)) return null;
    const hits = scope.columns.flatMap((c, i) => (c.has(name) ? [i] : []));
    return hits.length === 1 ? hits[0] : null;
  }

  equated(scope, a, x, b, y) {
    return a !== null && b !== null && b !== undefined && !!scope?.equal.some(([i, c, j, d]) =>
      (i === a && c === x && j === b && d === y) || (i === b && c === y && j === a && d === x));
  }

  // Relations des noms de colonnes de [a, b[, dans l'ordre du texte.
  originsOf(scope, a, b) {
    const out = [];
    for (let m = a; m < b; m++) {
      if (!["id", "qid"].includes(this.t[m].kind)) continue;
      if (this.isOp(m + 1, ".") && m + 2 < b) { out.push(this.relationOf(scope, this.t[m].upper, this.t[m + 2].text.replace(/^"|"$/g, "").toUpperCase())); m += 2; continue; }
      out.push(this.relationOf(scope, null, this.t[m].text.replace(/^"|"$/g, "").toUpperCase()));
    }
    return out;
  }

  // [a, b[ est-elle une expression du GROUP BY (keys) ? Les qualificatifs peuvent manquer d'un
  // côté, pas désigner deux relations différentes (a.x + 1 et b.x + 1).
  isKey(keys, a, b) {
    const bare = this.norm(a, b, true);
    if (!keys.has(this.norm(a, b)) && !keys.has(bare)) return false;
    const origins = keys.origins?.get(bare);
    if (!origins || keys.scope.equal.length) return true;
    const mine = this.originsOf(keys.scope, a, b);
    return origins.some((list) => list.length !== mine.length || list.every((rel, i) => sameRelation(rel, mine[i])));
  }

  // Priorité de l'opérateur le moins prioritaire de [a, b[, hors parenthèses et CASE : 1 pour
  // + - ||, 2 pour * /, 3 sans opérateur à deux opérandes.
  weakest(a, b) {
    let depth = 0, low = 3;
    for (let m = a; m < b; m++) {
      if (this.isOp(m, "(") || this.isWord(m, "CASE")) depth++;
      else if (this.isOp(m, ")") || this.isWord(m, "END")) depth--;
      else if (depth === 0 && m > a && this.isOp(m, "+", "-", "||", "*", "/")) low = Math.min(low, this.isOp(m, "*", "/") ? 2 : 1);
    }
    return low;
  }

  // Fin de l'expression du GROUP BY (keys) reprise à partir de m dans [a, b[, null sans elle :
  // g + 1 est un opérande de g + 1 + COUNT(*), mais pas de 1 + g + 1, ni de g + 1 * 2 (Oracle
  // compare des sous-expressions, lues de gauche à droite avec la priorité des opérateurs).
  groupedPart(a, m, b, keys) {
    if (!keys.size) return null;
    const before = m > a && this.isOp(m - 1, "+", "-", "||", "*", "/");
    let text = "", end = null;
    for (let e = m; e < b; e++) {
      text += this.norm(e, e + 1);
      const bare = this.norm(m, e + 1, true);
      if (![...keys].some((k) => k.startsWith(text) || k.startsWith(bare) || k.startsWith(bare + "."))) {
        // « e . » : le qualificatif n'est retiré qu'une fois le nom de colonne lu.
        if (!this.isOp(e, ".") && !this.isOp(e + 1, ".")) break;
        continue;
      }
      if (e === m || !this.isKey(keys, m, e + 1) || this.isOp(e + 1, ".")) continue;
      const low = this.weakest(m, e + 1);
      if (before && (this.isOp(m - 1, "*", "/") ? low < 3 : low < 2)) continue;
      if (this.isOp(e + 1, "*", "/") && low < 2) continue;
      end = e + 1;
    }
    return end;
  }

  checkBlock(k) {
    const sel = this.selectAt(k);
    const frm = sel.region("FROM");
    if (frm) {
      let depth = 0;
      for (let m = frm[0]; m < frm[1]; m++) {
        depth += (this.isOp(m, "(") ? 1 : 0) - (this.isOp(m, ")") ? 1 : 0);
        if (depth === 0 && this.isWord(m, "AS")) {
          return `ORA-03048: SQL reserved word 'AS' is not syntactically valid following '${this.t[m - 1].text}' - ` +
            "en Oracle, un alias de table s'écrit sans AS : FROM Vol V";
        }
      }
    }
    const items = sel.items;
    const group = sel.region("GROUP", 2);
    const having = sel.region("HAVING");
    const nested = this.nestedChecks(sel, group, having);
    if (nested !== undefined) return nested;
    // GROUP BY : un agrégat, ou l'alias d'un agrégat du SELECT (Oracle 23ai lit les alias dans
    // GROUP BY) : ORA-00934.
    for (const [s, e] of group ? this.splitTop(...group) : []) {
      const alias = e - s === 1 && items.find(([, , a]) => a && a.replace(/^"|"$/g, "").toUpperCase() ===
        this.t[s].text.replace(/^"|"$/g, "").toUpperCase());
      if (this.hasAggregate(s, e) || (alias && this.hasAggregate(alias[0], alias[1]))) {
        return groupFunctionNotAllowed(null, "GROUP");
      }
    }
    // Un HAVING sans GROUP BY fait de la table un seul groupe.
    const aggregated = group !== null || having !== null || items.some(([s, e]) => this.hasAggregate(s, e));
    if (!aggregated) return this.distinctOrder(sel);
    // GROUP BY 1 : Oracle regroupe par la constante, et le dit par ORA-03162 au lieu d'ORA-00979.
    const positional = group !== null && this.splitTop(...group).some(([s, e]) => e - s === 1 && this.t[s].kind === "num");
    const err = (message) => this.unknownColumn(message) ??
      (positional ? message.replace(/^ORA-00979/, "ORA-03162") : message);
    if (!group && having) {
      const name = this.uncovered(having[0], having[1], new Set(), []);
      if (name) return err(ORA_00979(name, "un HAVING sans GROUP BY fait de la table un seul groupe : " +
        "une colonne n'y est lue que dans un agrégat (ou ajoutez GROUP BY)"));
      const counted = items.some(([s, e]) => this.hasAggregate(s, e)) || this.hasAggregate(having[0], having[1]);
      if (!counted) return this.distinctOrder(sel);
      const star = items.find(([s, e]) => this.isOp(e - 1, "*"));
      if (star) {
        return "ORA-00937: not a single-group group function - avec un HAVING sans GROUP BY, le résultat " +
          "est une seule ligne : SELECT * n'y a pas de sens ; nommez des agrégats (COUNT(*), MAX(…)).";
      }
    }
    const keys = new Set(), columns = [];
    keys.scope = this.groupScope(sel);
    keys.origins = new Map();
    const origin = (text, rels) => keys.origins.set(text, [...(keys.origins.get(text) ?? []), rels]);
    if (group) {
      let exprs = [];
      for (const [s, e] of this.splitTop(group[0], group[1])) {
        if (this.isWord(s, "ROLLUP", "CUBE") && this.isOp(s + 1, "(")) {
          exprs = exprs.concat(this.splitTop(s + 2, e - 1));
        } else if (this.isWord(s, "GROUPING") && this.isWord(s + 1, "SETS")) {
          exprs = exprs.concat(this.splitTop(s + 3, e - 1).map(([x, y]) =>
            [x + (this.isOp(x, "(") ? 1 : 0), y - (this.isOp(y - 1, ")") ? 1 : 0)]));
        } else {
          exprs.push([s, e]);
        }
      }
      for (const [s, e] of exprs) {
        keys.add(this.norm(s, e)).add(this.norm(s, e, true));
        origin(this.norm(s, e, true), this.originsOf(keys.scope, s, e));
        // a + b et b + a, a * b et b * a : la même expression pour Oracle.
        const signs = [];
        for (let m = s + 1, depth = 0; m < e; m++) {
          depth += (this.isOp(m, "(") ? 1 : 0) - (this.isOp(m, ")") ? 1 : 0);
          if (depth === 0 && this.isOp(m, "+", "-", "||", "*", "/")) signs.push(m);
        }
        if (signs.length === 1 && this.isOp(signs[0], "+", "*")) {
          const swapped = this.norm(signs[0] + 1, e, true) + this.t[signs[0]].text + this.norm(s, signs[0], true);
          keys.add(swapped);
          origin(swapped, [...this.originsOf(keys.scope, signs[0] + 1, e), ...this.originsOf(keys.scope, s, signs[0])]);
        }
        if (e - s === 1 && ["id", "qid"].includes(this.t[s].kind)) {
          const name = this.t[s].upper.replace(/^"|"$/g, "");
          columns.push([null, name, this.relationOf(keys.scope, null, name)]);
        } else if (e - s === 3 && this.isOp(s + 1, ".")) {
          const qual = this.t[s].upper, name = this.t[s + 2].upper.replace(/^"|"$/g, "");
          columns.push([qual, name, this.relationOf(keys.scope, qual, name)]);
        }
      }
    }
    for (const [s, e, alias] of items) {
      if (this.isKey(keys, s, e) ||
          (alias && columns.some(([q, n]) => q === null && n === alias.replace(/^"|"$/g, "")))) continue;
      const name = this.uncovered(s, e, keys, columns);
      if (name) {
        if (group === null) {
          return err(`ORA-00937: not a single-group group function - « ${name} » n'est pas agrégé : ` +
            "ajoutez un GROUP BY sur cette colonne ou retirez-la du SELECT");
        }
        return err(ORA_00979(name, "toute colonne du SELECT hors fonction d'agrégat doit figurer dans le GROUP BY"));
      }
    }
    if (having) {
      // Oracle 23ai admet dans HAVING les alias de colonne du SELECT (« HAVING nb > 1 »).
      const aliases = items.filter(([, , a]) => a).map(([, , a]) => [null, a.replace(/^"|"$/g, "")]);
      // Une fonction analytique dans HAVING : ORA-30483, donnée à l'exécution (error-explain.js).
      const window = this.t.slice(...having).some((t, i) => this.isWord(having[0] + i, "OVER"));
      const name = window ? null : this.uncovered(having[0], having[1], keys, columns.concat(aliases));
      if (name) return err(ORA_00979(name, "dans HAVING, une colonne doit être groupée ou agrégée"));
    }
    const subquery = this.groupedSubqueries(sel, group, having, columns);
    if (subquery) return subquery;
    const distinct = this.distinctOrder(sel);
    if (distinct || !group) return distinct;
    // Tri d'une requête qui regroupe : numéro, alias du SELECT, expression groupée ou agrégat.
    const aliases = items.filter(([, , a]) => a).map(([, , a]) => [null, a.replace(/^"|"$/g, "").toUpperCase()]);
    for (const [s, e] of this.sortKeys(sel)) {
      const name = this.uncovered(s, e, keys, columns.concat(aliases));
      if (name) return err(ORA_00979(name, "ORDER BY trie les groupes : il ne lit que des colonnes du GROUP BY, des agrégats ou des alias du SELECT"));
    }
    return null;
  }

  // Clés de tri [a, b[ de la requête sel, sans ASC, DESC ni NULLS FIRST / LAST. Aucune après une
  // opération ensembliste : le tri est celui de l'ensemble.
  sortKeys(sel) {
    const order = sel.region("ORDER", 2);
    if (!order) return [];
    const setOp = (m) => m >= 0 && this.isWord(m, ...SET_OPS, "ALL");
    if (setOp(sel.end) || setOp(sel.k - 1) || (sel.k > 0 && this.isOp(sel.k - 1, "(") && setOp(sel.k - 2))) return [];
    return this.splitTop(...order).map(([s, e]) => {
      if (this.isWord(e - 2, "NULLS") && this.isWord(e - 1, "FIRST", "LAST")) e -= 2;
      if (this.isWord(e - 1, "ASC", "DESC")) e--;
      return [s, e];
    });
  }

  // Sous-requêtes d'une requête qui regroupe. Sans GROUP BY (ou GROUP BY ()), Oracle refuse toute
  // sous-requête de la liste hors d'un agrégat, même sans corrélation (ORA-00937). Avec GROUP BY,
  // une sous-requête de la liste, de HAVING ou de l'ORDER BY ne lit de la requête englobante que
  // des colonnes groupées (ORA-00979). Seules les références sûres sont jugées : colonne
  // qualifiée par une relation de ce FROM, ou nue et propre à ses tables ; ni dans un agrégat, ni
  // citée par une expression du GROUP BY (GROUP BY EXTRACT(YEAR FROM d)).
  groupedSubqueries(sel, group, having, columns) {
    const t = this.t;
    const reading = this.reading();
    // Sous-requêtes [ouvrante, fermante] de [a, b[, hors des arguments d'un agrégat.
    const inside = (a, b) => {
      const out = [];
      for (let m = a; m < b; m++) {
        const agg = t[m].kind === "id" && AGGREGATES.has(t[m].upper) && this.isOp(m + 1, "(");
        if (!agg && !(this.isOp(m, "(") && this.isSubquery(m))) continue;
        const close = this.matchParen(agg ? m + 1 : m, b);
        if (close === null) return out;
        if (!agg) out.push([m, close]);
        m = close;
      }
      return out;
    };
    const lists = sel.items.flatMap(([s, e]) => inside(s, e));
    const empty = group !== null && group[1] - group[0] === 2 && this.isOp(group[0], "(");
    if ((group === null || empty) && lists.length) {
      return "ORA-00937: not a single-group group function - sans GROUP BY, un agrégat fait de la table une seule " +
        "ligne : Oracle refuse une sous-requête à côté de lui dans le SELECT. Calculez l'agrégat dans une autre " +
        "sous-requête (SELECT (SELECT COUNT(*) FROM …) / (SELECT COUNT(*) FROM …) FROM DUAL), ou placez la " +
        "sous-requête dans le FROM.";
    }
    const bare = (k) => t[k].text.replace(/^"|"$/g, "").toUpperCase();
    const nameOf = (rel) => (rel.alias !== null ? bare(rel.alias) : rel.table !== null ? bare(rel.table) : null);
    const grouped = new Set(columns.map(([, n]) => n));
    for (const [s, e] of group ? this.splitTop(...group) : []) {
      // GROUP BY alias (Oracle 23ai) : les colonnes de l'élément qu'il nomme.
      const item = e - s === 1 && sel.items.find(([, , a]) => a && a.replace(/^"|"$/g, "").toUpperCase() === bare(s));
      for (const [x, y] of item ? [[s, e], item] : [[s, e]]) {
        for (let m = x; m < y; m++) if (["id", "qid"].includes(t[m].kind)) grouped.add(bare(m));
      }
    }
    const schema = new Map(Object.entries(this.schema?.() ?? {}).map(([n, cols]) => [n.toUpperCase(), new Set(cols.map((c) => c.toUpperCase()))]));
    const ctes = new Set(reading.ctes.map((c) => bare(c.name)));
    const colsOf = (rel) => (rel.table !== null && rel.schema === null && !ctes.has(bare(rel.table)) ? schema.get(bare(rel.table)) ?? null : null);
    const named = new Set(reading.relations.flatMap((rel) => [rel.table, rel.alias, rel.schema]));
    const order = sel.region("ORDER", 2);
    const subs = [...lists, ...(having ? inside(...having) : []), ...(order ? inside(...order) : [])];
    for (const [open, close] of subs) {
      for (let m = open + 1; m < close; m++) {
        if (t[m].kind === "id" && AGGREGATES.has(t[m].upper) && this.isOp(m + 1, "(")) {
          m = this.matchParen(m + 1, close) ?? close;
          continue;
        }
        if (!["id", "qid"].includes(t[m].kind) || named.has(m) || this.isOp(m - 1, ".")) continue;
        // EXTRACT(YEAR FROM …), INTERVAL '2' DAY TO SECOND : des unités, pas des colonnes.
        if ((this.isOp(m - 1, "(") && this.isWord(m - 2, "EXTRACT")) || t[m - 1].kind === "str" || this.isWord(m - 1, "TO")) continue;
        const qualified = this.isOp(m + 1, ".") && ["id", "qid"].includes(t[m + 2]?.kind) && !this.isOp(m + 3, "(", ".");
        if (!qualified && (this.isOp(m + 1, "(", ".") || (t[m].kind === "id" && KEYWORDS.has(t[m].upper)))) continue;
        const column = bare(qualified ? m + 2 : m);
        if (grouped.has(column) || PSEUDO_COLUMNS.has(column)) continue;
        // Requêtes traversées, de la sous-requête jusqu'à sel : aucune ne fournit le nom.
        let hidden = false, s = reading.selectOf(m);
        for (; s && s !== sel && !hidden; s = reading.selectOf(s.k)) {
          hidden = qualified ? s.from.some((rel) => nameOf(rel) === bare(m))
            : s.items.some(([, , a]) => a && a.replace(/^"|"$/g, "").toUpperCase() === column) ||
              s.from.some((rel) => !colsOf(rel) || colsOf(rel).has(column));
        }
        if (hidden || s !== sel) continue;
        const known = qualified ? sel.from.some((rel) => nameOf(rel) === bare(m)) : sel.from.some((rel) => colsOf(rel)?.has(column));
        if (!known) continue;
        const shown = qualified ? `${bare(m)}.${column}` : column;
        const message = ORA_00979(shown, "une sous-requête placée dans le SELECT, HAVING ou l'ORDER BY d'une requête " +
          "qui regroupe est évaluée une fois par groupe : elle ne peut y lire que des colonnes du GROUP BY");
        return qualified ? message.replace(`"${shown}"`, `"${bare(m)}"."${column}"`) : message;
      }
    }
    return null;
  }

  // SELECT DISTINCT … ORDER BY : chaque clé de tri doit être une expression de la liste, son
  // alias ou son numéro, ou ne lire que des colonnes de la liste (ORA-01791). Pas après une
  // opération ensembliste (le tri est celui de l'ensemble), ni avec * ou une sous-requête.
  distinctOrder(sel) {
    if (!this.isWord(sel.k + 1, "DISTINCT", "UNIQUE")) return null;
    const order = this.sortKeys(sel);
    const items = sel.items;
    if (items.some(([, e]) => this.isOp(e - 1, "*"))) return null;
    const keys = new Set(items.map(([s, e]) => this.norm(s, e)));
    const columns = [];
    for (const [s, e, alias] of items) {
      if (alias) columns.push([null, alias.replace(/^"|"$/g, "").toUpperCase()]);
      const last = e - s === 1 ? s : e - s === 3 && this.isOp(s + 1, ".") ? s + 2 : null;
      if (last !== null && ["id", "qid"].includes(this.t[last].kind)) {
        columns.push([null, this.t[last].upper.replace(/^"|"$/g, "")]);
      }
    }
    for (const [s, e] of order) {
      if (e - s === 1 && this.t[s].kind === "num") continue;
      if (this.t.slice(s, e).some((t) => t.kind === "id" && t.upper === "SELECT")) continue;
      if (keys.has(this.norm(s, e))) continue;        // l'expression même de la liste
      const name = this.uncovered(s, e, keys, columns);
      if (name) {
        // Colonne qui n'existe nulle part : Oracle dit d'abord ORA-00904.
        const message = `ORA-01791: not a SELECTed expression - avec SELECT DISTINCT, le tri ne peut porter que sur ` +
          `ce que la liste du SELECT rend : « ${name} » n'y est pas. Ajoutez-le à la liste (au risque de ` +
          "changer les doublons éliminés) ou triez sur une colonne affichée.";
        return this.unknownColumn(message) ?? message;
      }
    }
    return null;
  }

  // Colonne d'un refus de regroupement (ORA-00979, 00937) qui n'existe nulle part : Oracle dit
  // d'abord ORA-00904. Seulement si toutes les tables de l'instruction sont connues du schéma.
  unknownColumn(message) {
    const m = /^ORA-\d+: (?:"([^"]+)"|[^«]*« ([^»]+) »)/.exec(message);
    if (!m || !this.schema) return null;
    const col = (m[1] ?? m[2]).toUpperCase();
    if (PSEUDO_COLUMNS.has(col)) return null;
    const schema = this.schema();
    const tables = new Map(Object.keys(schema).map((t) => [t.toUpperCase(), schema[t]]));
    const q = this.reading();
    const ctes = new Set(q.ctes.map((c) => this.t[c.name].text.replace(/^"|"$/g, "").toUpperCase()));
    const known = new Set();
    for (const rel of q.relations) {
      if (rel.table === null) continue;
      const table = this.t[rel.table].text.replace(/^"|"$/g, "").toUpperCase();
      if (ctes.has(table)) continue;
      if (!tables.has(table)) return null;
    }
    for (const cols of tables.values()) for (const c of cols) known.add(c.toUpperCase());
    for (const sel of q.selects) for (const [, , a] of sel.items) if (a) known.add(a.replace(/^"|"$/g, "").toUpperCase());
    for (const c of q.ctes) for (const k of c.columns) known.add(this.t[k].text.replace(/^"|"$/g, "").toUpperCase());
    if (known.has(col)) return null;
    const hint = /^[0-9]/.test(col)
      ? `entre guillemets doubles, ${col} est un nom de colonne : un nombre s'écrit sans guillemets (${col})`
      : `aucune table de la requête n'a de colonne ${col}`;
    return `ORA-00904: "${col}": invalid identifier - ${hint}.`;
  }

  // Agrégats imbriqués (codes d'Oracle 23ai) : trois niveaux ou un agrégat imbriqué dans HAVING
  // (ORA-00935), sans GROUP BY (ORA-00978) ; la liste porte alors sur les groupes : une colonne
  // hors agrégat est refusée, même groupée (ORA-00937), et un agrégat simple, ou l'agrégat
  // extérieur hors de ses agrégats, ne lit que des expressions du GROUP BY (ORA-00979).
  // Rend undefined si la liste n'a pas d'agrégat imbriqué (contrôles ordinaires).
  nestedChecks(sel, group, having) {
    const deep = "ORA-00935: group function is nested too deeply - ";
    if (having && this.aggregateCalls(...having).some((c) => c.inner.length > 0)) {
      return `${deep}HAVING compare la valeur de chaque groupe : un agrégat d'agrégat (MAX(COUNT(*))) ` +
        "n'y a qu'une valeur pour tous les groupes ; comparez à une sous-requête (HAVING COUNT(*) = " +
        "(SELECT MAX(COUNT(*)) FROM … GROUP BY …)).";
    }
    if (!this.nestedAggregates(sel)) return undefined;
    const calls = sel.items.flatMap(([s, e]) => this.aggregateCalls(s, e));
    if (calls.some((c) => c.inner.some((i) => i.inner.length > 0))) {
      return `${deep}Oracle n'imbrique que deux agrégats (MAX(COUNT(*))), pas trois.`;
    }
    if (!group) {
      return "ORA-00978: nested group function without GROUP BY - un agrégat d'agrégat (MAX(COUNT(*))) " +
        "porte sur les valeurs de chaque groupe : il faut un GROUP BY qui définit ces groupes.";
    }
    for (const [s, e] of sel.items) {
      const name = this.uncovered(s, e, new Set(), []);
      if (name) {
        return `ORA-00937: not a single-group group function - « ${name} » n'est pas agrégé : avec un ` +
          "agrégat d'agrégat (MAX(COUNT(*))), le résultat est une seule ligne ; retirez cette colonne " +
          "ou agrégez-la, ou utilisez une sous-requête pour retrouver le groupe.";
      }
    }
    const keys = new Set(), columns = [];
    for (const [s, e] of this.splitTop(...group)) {
      keys.add(this.norm(s, e));
      if (e - s === 1) columns.push([null, this.t[s].upper.replace(/^"|"$/g, "")]);
      else if (e - s === 3 && this.isOp(s + 1, ".")) columns.push([this.t[s].upper, this.t[s + 2].upper.replace(/^"|"$/g, "")]);
    }
    for (const c of calls) {
      // Hors des agrégats intérieurs : uncovered les saute.
      const name = this.uncovered(c.k + 2, c.close, keys, columns);
      if (name) {
        return ORA_00979(name, "à côté d'un agrégat d'agrégat, un agrégat porte sur les groupes : " +
          "il ne lit que des colonnes du GROUP BY");
      }
    }
    return null;
  }

  // Rôle de chaque nom entre guillemets : « rel » (relation : sous-requête du WITH, table ou
  // alias de table) ou « col » (colonne ou alias de colonne). Un nom suivi d'un point qualifie
  // une colonne ; dans une clause FROM, il nomme une relation ; ailleurs, une colonne.
  // Les noms que la requête définit elle-même sont valides avec leur casse exacte, dans leur
  // rôle et leur portée, bloc SELECT par bloc :
  // - un alias de colonne ne vaut que dans son bloc (ni au-dessus, ni dans ses sous-requêtes) ;
  // - une table dérivée (sous-requête du FROM) expose ses colonnes à son bloc parent, et une
  //   sous-requête du WITH à toute la requête, comme les noms et listes de colonnes du WITH ;
  // - un alias de table vaut dans son bloc et dans ses sous-requêtes (corrélation).
  // visible(m) : le nom entre guillemets en position m est défini là où il est employé.
  quotedNames() {
    const n = this.t.length;
    const quoted = (m) => m < n && this.t[m].kind === "qid" && this.t[m].text.startsWith('"');
    // Fin d'une expression ou d'une table : un nom qui la suit directement en est l'alias.
    const operandEnd = (m) => ["qid", "num", "str"].includes(this.t[m].kind) || this.isOp(m, ")") ||
      this.isWord(m, "END") || (this.t[m].kind === "id" && !KEYWORDS.has(this.t[m].upper));
    // Ce qui peut suivre un alias : séparateur, fin de bloc ou mot-clé (FROM, WHERE, JOIN, ORDER…).
    const afterAlias = (m) => m >= n || this.isOp(m, ",") || this.isOp(m, ")") ||
      this.isOp(m, ";") || (this.t[m].kind === "id" && KEYWORDS.has(this.t[m].upper));
    // Structure : instructions, blocs, clause de chaque jeton, WITH (Lecture d'une requête).
    // Un alias ou un WITH ne vaut que dans son instruction ; un nom créé par le LDD (table, vue,
    // colonne, contrainte) vaut dans son instruction et dans les suivantes (created).
    const q = this.reading();
    const match = (k) => q.match(k);
    const stmtOf = (k) => q.statementOf(k);
    const starts = q.statements.map((st) => st.start);
    const sets = () => ({ rel: new Set(), col: new Set(), con: new Set(), idx: new Set() });
    const global = starts.map(sets), created = starts.map(sets);
    const role = new Array(n).fill("col");
    // Rôle imposé par le mot qui précède : relation après INTO, UPDATE, TABLE, VIEW,
    // REFERENCES ou RENAME TO (et ON d'un CREATE INDEX) ; contrainte après CONSTRAINT ;
    // index après INDEX. Un nom qualifié par un schéma (app."Tq") se lit comme sans lui.
    const schema = (m) => m > 1 && this.isOp(m - 1, ".") && ["id", "qid"].includes(this.t[m - 2].kind);
    const named = (k) => this.isOp(k + 1, ".") && ["id", "qid"].includes(this.t[k + 2]?.kind) ? k + 2 : k;
    const forced = new Array(n).fill(null);
    for (let m = 1; m < n; m++) {
      if (!quoted(m)) continue;
      const p = schema(m) ? m - 2 : m;
      if (p < 1) continue;
      if (this.isWord(p - 1, "INTO", "UPDATE", "TABLE", "VIEW", "REFERENCES") ||
          (this.isWord(p - 1, "TO") && this.isWord(p - 2, "RENAME"))) forced[m] = "rel";
      else if (this.isWord(p - 1, "CONSTRAINT")) forced[m] = "con";
      else if (this.isWord(p - 1, "INDEX")) forced[m] = "idx";
    }
    // LDD : noms créés. asQuery : instructions dont la requête nomme les colonnes créées
    // (CREATE VIEW … AS SELECT, CREATE TABLE … AS SELECT).
    const asQuery = new Set();
    // Noms entre guillemets juste après « ( » ou « , » au niveau de la parenthèse ouverte en k.
    const listed = (k) => {
      const out = [];
      for (let j = k + 1, depth = 0; j < n && depth >= 0; j++) {
        if (this.isOp(j, "(")) depth++;
        else if (this.isOp(j, ")")) depth--;
        else if (depth === 0 && quoted(j) && (this.isOp(j - 1, "(") || this.isOp(j - 1, ","))) out.push(j);
      }
      return out;
    };
    starts.forEach((st, s) => {
      const made = created[s];
      let k = st;
      if (this.isWord(k, "CREATE") && this.isWord(k + 1, "INDEX", "UNIQUE", "BITMAP")) {
        k = named(k + (this.isWord(k + 1, "INDEX") ? 2 : 3));
        if (quoted(k)) made.idx.add(this.t[k].text);
        const on = named(k + 2);
        if (this.isWord(k + 1, "ON") && quoted(on)) forced[on] = "rel";
      } else if (this.isWord(k, "CREATE")) {
        k++;
        while (this.isWord(k, "OR", "REPLACE", "FORCE", "NOFORCE", "GLOBAL", "PRIVATE", "TEMPORARY")) k++;
        if (!this.isWord(k, "TABLE", "VIEW")) return;
        const view = this.isWord(k, "VIEW");
        k = named(k + 1);
        if (quoted(k)) made.rel.add(this.t[k].text);
        k++;
        if (this.isOp(k, "(")) {
          if (match(k) < 0) return;
          listed(k).forEach((j) => made.col.add(this.t[j].text));
          k = match(k) + 1;
        }
        if (this.isWord(k, "AS") || view) asQuery.add(s);
        for (let j = st; j < n && stmtOf(j) === s; j++) if (forced[j] === "con") made.con.add(this.t[j].text);
      } else if (this.isWord(k, "ALTER") && this.isWord(k + 1, "TABLE")) {
        for (let j = k + 2; j < n && stmtOf(j) === s; j++) {
          if (this.isWord(j, "ADD", "MODIFY") && this.isOp(j + 1, "(")) {
            listed(j + 1).forEach((c) => made.col.add(this.t[c].text));
          } else if (quoted(j) && (this.isWord(j - 1, "ADD") ||
              (this.isWord(j - 1, "TO") && this.isWord(j - 3, "COLUMN")))) {
            made.col.add(this.t[j].text);
          } else if (quoted(j) && this.isWord(j - 1, "TO") && this.isWord(j - 3, "CONSTRAINT")) {
            forced[j] = "con";
            made.con.add(this.t[j].text);
          } else if (quoted(j) && forced[j] === "rel" && this.isWord(j - 1, "TO")) {
            made.rel.add(this.t[j].text);
          } else if (forced[j] === "con" && !this.isWord(j - 2, "DROP", "ENABLE", "DISABLE", "RENAME", "MODIFY")) {
            made.con.add(this.t[j].text);
          }
        }
      }
    });
    // WITH nom [("col", …)] AS ( … ) : nom de relation et colonnes valables dans toute l'instruction.
    const cteBody = new Set();
    for (const { name, columns, body } of q.ctes) {
      cteBody.add(body);
      if (quoted(name)) { role[name] = "rel"; global[stmtOf(name)].rel.add(this.t[name].text); }
      columns.filter(quoted).forEach((c) => { role[c] = "col"; global[stmtOf(name)].col.add(this.t[c].text); });
    }
    // Noms définis par bloc SELECT : alias de colonne (col ; seule la 1re branche d'une
    // opération ensembliste nomme les colonnes), alias de table (rel), colonnes exposées au
    // bloc par ses tables dérivées et branches (exported).
    const blocks = q.blocks.map((b) => ({ ...b, col: new Set(), rel: new Set(), exported: new Set() }));
    for (let m = 0; m < n; m++) {
      if (!quoted(m) || cteBody.has(m + 2) || role[m] === "rel") continue;
      const inFrom = q.clauseAt(m) === "from";
      if (forced[m]) role[m] = forced[m];
      else if (this.isOp(m + 1, ".") || inFrom) role[m] = "rel";
      if (m > 0 && (this.isWord(m - 1, "AS") || (operandEnd(m - 1) && afterAlias(m + 1)))) {
        const block = blocks[q.blockOf(m)];
        if (inFrom) block.rel.add(this.t[m].text);
        else if (!q.afterSetOp(m)) block.col.add(this.t[m].text);
      }
    }
    // Colonnes exposées : une table dérivée ou une branche entre parenthèses d'une opération
    // ensembliste au bloc parent, une sous-requête du WITH à toute la requête. Un bloc enfant
    // a un numéro plus grand que son parent : le parcours à rebours propage de proche en proche.
    for (let b = blocks.length - 1; b > 0; b--) {
      const { parent, kind, statement, col, exported } = blocks[b];
      const target = kind === "cte" ? global[statement].col
        : ["derived", "branch"].includes(kind) ? blocks[parent].exported : null;
      if (target) for (const name of [...col, ...exported]) target.add(name);
    }
    // Colonnes nommées par la requête d'un CREATE VIEW / CREATE TABLE … AS SELECT.
    for (const s of asQuery) {
      if (q.statements[s] === undefined) continue;
      const { col, exported } = blocks[q.statements[s].block];
      for (const name of [...col, ...exported, ...global[s].col]) created[s].col.add(name);
    }
    const visible = (m) => {
      const text = this.t[m].text, r = role[m];
      for (let s = 0; s <= stmtOf(m); s++) if (created[s][r].has(text)) return true;
      if (r === "con" || r === "idx") return false;
      if (global[stmtOf(m)][r].has(text)) return true;
      if (r === "col" && blocks[q.blockOf(m)].col.has(text)) return true;
      for (let b = q.blockOf(m); b >= 0; b = blocks[b].parent) {
        if ((r === "rel" ? blocks[b].rel : blocks[b].exported).has(text)) return true;
      }
      return false;
    };
    return { visible, role };
  }

  // Alias de colonne employé hors des clauses qui l'admettent. Oracle 23ai lit un alias du
  // SELECT dans GROUP BY, HAVING et ORDER BY de son bloc, mais pas dans WHERE, ON,
  // START WITH / CONNECT BY, ni dans les sous-requêtes (ORA-00904) ; SQLite, lui, l'accepte.
  // Un nom de vraie colonne reste la colonne : colonne d'une table du FROM du bloc ou d'un
  // bloc englobant (schema), colonne créée par le LDD du texte, liste de colonnes d'un WITH,
  // alias d'une table dérivée, d'un WITH ou de la requête d'un CREATE VIEW / TABLE … AS.
  // Sans schéma, pas de contrôle.
  aliasMisuse(schema) {
    const n = this.t.length;
    const op = (m, ...x) => m >= 0 && this.isOp(m, ...x);
    const word = (m, ...x) => m >= 0 && this.isWord(m, ...x);
    const name = (m) => (this.t[m].kind === "qid" ? this.t[m].text.slice(1, -1) : this.t[m].upper);
    const isName = (m) => m >= 0 && m < n && ((this.t[m].kind === "qid" && this.t[m].text.startsWith('"')) ||
      (this.t[m].kind === "id" && !KEYWORDS.has(this.t[m].upper)));
    // Colonnes de chaque table du schéma, sous les deux casses (nom SQLite tel qu'écrit,
    // et en majuscules comme Oracle le lit sans guillemets).
    const tableColumns = new Map();
    for (const [table, cols] of Object.entries(schema ?? {})) {
      const set = new Set();
      for (const c of cols ?? []) { set.add(String(c)); set.add(String(c).toUpperCase()); }
      tableColumns.set(table, set);
      tableColumns.set(table.toUpperCase(), set);
    }
    const real = new Set();
    // LDD du texte et listes de colonnes : noms après « ( », « , », ADD ou TO d'un CREATE / ALTER,
    // et colonnes d'un « nom (a, b) AS ( » (WITH).
    for (let m = 0, ddl = false; m < n; m++) {
      if (m === 0 || op(m - 1, ";")) ddl = word(m, "CREATE", "ALTER");
      if (ddl && isName(m) && (op(m - 1, "(", ",") || word(m - 1, "ADD", "TO"))) real.add(name(m));
      if (op(m, "(") && m > 0 && isName(m - 1)) {
        const g = this.matchParen(m, n);
        if (g !== null && word(g + 1, "AS") && op(g + 2, "(")) {
          for (let j = m + 1; j < g; j++) if (isName(j)) real.add(name(j));
        }
      }
    }
    // Blocs SELECT : fin, clauses, alias (nom → position de sa définition).
    const q = this.reading();
    const blocks = new Map();
    for (const sel of q.selects) {
      const { k } = sel;
      const aliases = new Map();
      for (const [, e, alias] of sel.items) {
        if (alias) { const at = word(e, "AS") ? e + 1 : e; aliases.set(name(at), at); }
      }
      // Requête qui nomme des colonnes : table dérivée, WITH, CREATE VIEW / TABLE … AS.
      const opener = op(k - 1, "(") ? k - 2 : k - 1;
      const exported = word(k - 1, "AS") || (op(k - 1, "(") &&
        (opener < 0 || word(opener, "FROM", "JOIN", "AS") || op(opener, ",", "(")));
      if (exported) for (const a of aliases.keys()) real.add(a);
      // Tables du FROM (au premier niveau du bloc) et leurs colonnes.
      const columns = [];
      for (const it of sel.from) {
        if (it.table === null || !isName(it.start)) continue;
        const t = op(it.start + 1, ".") && isName(it.start + 2) ? it.start + 2 : it.start;  // schéma.table
        const cols = tableColumns.get(this.t[t].kind === "qid" ? name(t) : this.t[t].text) ?? tableColumns.get(name(t));
        if (cols) columns.push(cols);
      }
      blocks.set(sel, { aliases, columns });
    }
    const own = (m) => blocks.get(q.selectOf(m)) ?? null;
    const parentOf = new Map([...blocks].map(([sel, b]) => [b, own(sel.k)]));
    for (const [sel, b] of blocks) {
      // Conditions du bloc : WHERE, START WITH, CONNECT BY, et ON des jointures du FROM.
      const ranges = [sel.region("WHERE"), sel.region("START", 2), ...sel.connects.map((p) => sel.regionAt(p, 2)), ...sel.ons]
        .filter(Boolean);
      for (const [a, z] of ranges) {
        for (let m = a; m < z; m++) {
          if (!isName(m) || op(m - 1, ".", ":") || op(m + 1, ".", "(") || own(m) !== b) continue;
          const text = name(m);
          if (real.has(text)) continue;
          let column = false;
          for (let c = b; c && !column; c = parentOf.get(c)) column = c.columns.some((cols) => cols.has(text));
          if (column) continue;
          for (let c = b; c; c = parentOf.get(c)) {
            if (c.aliases.has(text)) {
              return `ORA-00904: "${text}": invalid identifier - « ${text} » est un alias défini dans le SELECT` +
                (c === b ? "" : " d'une requête englobante") + " : Oracle ne l'admet que dans GROUP BY, HAVING et " +
                "ORDER BY de son bloc ; dans une condition, répétez l'expression ou passez par une sous-requête";
            }
          }
        }
      }
    }
    return null;
  }

  // Relation préfixée d'un schéma (« S.T ») : la page n'a qu'un schéma, celui de l'étudiant, et
  // n'en connaît pas le nom. Comme Oracle pour un schéma inexistant : ORA-01918 pour l'objet
  // que crée un CREATE TABLE / VIEW / INDEX, ORA-00942 avec le nom complet partout ailleurs.
  schemaPrefix() {
    this.dropped = new Set();   // jetons du nom d'un DROP … IF EXISTS S.T, hors contrôle de casse
    const t = this.t;
    const n = t.length;
    const up = (m) => (m >= 0 && m < n && t[m].kind === "id" ? t[m].upper : "");
    const op = (m, o) => m >= 0 && m < n && t[m].kind === "op" && t[m].text === o;
    const isName = (m) => m >= 0 && m < n && (t[m].kind === "id" || t[m].kind === "qid");
    const BEFORE = new Set(["FROM", "JOIN", "INTO", "UPDATE", "DELETE", "TABLE", "VIEW", "REFERENCES", "INDEX", "EXISTS"]);
    const q = this.reading();
    for (let m = 0; m < n; m++) {
      if (!isName(m) || !op(m + 1, ".") || !isName(m + 2) || op(m + 3, ".")) continue;
      const start = q.statements[q.statementOf(m)].start;
      const before = up(m - 1);
      // CREATE [OR REPLACE] [GLOBAL|PRIVATE TEMPORARY | UNIQUE | BITMAP] TABLE|VIEW|INDEX
      // [IF NOT EXISTS] cible
      let k = start + (up(start + 1) === "OR" && up(start + 2) === "REPLACE" ? 3 : 1);
      if (["GLOBAL", "PRIVATE"].includes(up(k)) && up(k + 1) === "TEMPORARY") k += 2;
      else if (["UNIQUE", "BITMAP"].includes(up(k))) k++;
      const ifMissing = up(k + 1) === "IF" && up(k + 2) === "NOT" && up(k + 3) === "EXISTS";
      const creates = up(start) === "CREATE" && m === k + 1 + (ifMissing ? 3 : 0) &&
        ["TABLE", "VIEW", "INDEX"].includes(up(k));
      // DROP … IF EXISTS S.T : rien à supprimer, Oracle ne dit rien (voir rewriteDropPrefixed).
      if (up(start) === "DROP" && before === "EXISTS" && up(m - 2) === "IF") {
        this.dropped.add(m).add(m + 2);
        continue;
      }
      const relation = (BEFORE.has(before) && !(before === "FROM" && q.clauseAt(m - 1) === "call")) ||
        (op(m - 1, ",") && q.clauseAt(m) === "from") ||
        (before === "ON" && up(start) === "CREATE" && up(k) === "INDEX");
      // Oracle nomme un « user or role » pour CREATE VIEW IF NOT EXISTS.
      const created = creates && (ifMissing && up(k) === "VIEW" ? "role" : "user");
      if (creates || relation) return schemaPrefixError(t[m].text, t[m + 2].text, created);
    }
    return null;
  }

  // TRIM : formes que SQLite accepterait (TRIM(s, c)) ou comprendrait mal, refusées par Oracle.
  trimForms() {
    const hint = " - sous Oracle : TRIM([LEADING | TRAILING | BOTH] 'c' FROM chaîne), un seul caractère " +
      "à retirer (plusieurs : LTRIM, RTRIM)";
    for (let k = 0; k + 1 < this.t.length; k++) {
      if (!this.trimCall(k)) continue;
      const m = this.matchParen(k + 1, this.t.length);
      if (m === null) continue;
      let i = k + 2;
      const mode = this.isWord(i, "LEADING", "TRAILING", "BOTH");
      if (mode) i++;
      let from = null, depth = 0;
      for (let x = i; x < m && from === null; x++) {
        depth += (this.isOp(x, "(") ? 1 : 0) - (this.isOp(x, ")") ? 1 : 0);
        if (depth === 0 && this.isWord(x, "FROM")) from = x;
      }
      if (from === null && mode) return `ORA-00923: FROM keyword not found where expected${hint}`;
      if (from === i && !mode) return `ORA-30000: missing either trim specification or char expression in TRIM${hint}`;
      if ((from === null && i < m && this.splitTop(i, m).length > 1) ||
          (from !== null && from + 1 < m && this.splitTop(from + 1, m).length > 1)) {
        return `ORA-00907: missing right parenthesis${hint}`;
      }
    }
    return null;
  }

  // Appels de fonction (nom suivi de « ( ») : refusés comme par Oracle si la fonction lui est
  // inconnue, n'est pas simulée ou reçoit un mauvais nombre d'arguments (oracle-functions.js).
  // Ne sont pas des appels : un type (NUMBER(5)), une liste de colonnes après INTO, TABLE,
  // VIEW, REFERENCES ou ON (CREATE INDEX), un nom qualifié (s.f(…)), une requête nommée
  // (WITH w (x) AS (…)) et les mots-clés suivis d'une parenthèse (IN, OVER, MODIFY…).
  functionCalls() {
    const t = this.t;
    let start = 0;
    for (let k = 0; k + 1 < t.length; k++) {
      if (this.isOp(k, ";")) { start = k + 1; continue; }
      if (t[k].kind !== "id" || !this.isOp(k + 1, "(")) continue;
      const up = t[k].upper;
      if (KEYWORDS.has(up) || NOT_CALLS.has(up) || TYPE_NAMES.has(up)) continue;
      const prev = k > start ? (t[k - 1].kind === "id" ? t[k - 1].upper : t[k - 1].text) : null;
      if (prev === "." || ["INTO", "TABLE", "VIEW", "REFERENCES"].includes(prev)) continue;
      // INSERT INTO table alias (colonnes) : l'alias précède la liste de colonnes.
      if (k - start >= 2 && t[k - 1].kind !== "op" && this.isWord(k - 2, "INTO")) continue;
      // CREATE TABLE IF NOT EXISTS t (…) : un nom de table.
      if (prev === "EXISTS" && this.isWord(k - 2, "NOT") && this.isWord(k - 3, "IF")) continue;
      // Précision d'un intervalle : INTERVAL '1' DAY(2), INTERVAL DAY(2) TO SECOND(6).
      if (TIME_UNITS.has(up) && (["INTERVAL", "TO"].includes(prev) || this.isWord(k - 2, "INTERVAL"))) continue;
      if (prev === "ON" && this.isWord(start, "CREATE") &&
          [start + 1, start + 2].some((x) => this.isWord(x, "INDEX"))) continue;
      const m = this.matchParen(k + 1, t.length);
      if (m === null) continue;
      if (["WITH", "RECURSIVE", ","].includes(prev) && this.isWord(m + 1, "AS") && this.isOp(m + 2, "(")) continue;
      const n = m === k + 2 ? 0 : this.splitTop(k + 2, m).length;
      const error = functionError(up, n, up, this.isWord(k + 2, "DISTINCT"));
      if (error) return error;
    }
    return null;
  }

  // Mot réservé d'Oracle (catalogue RESERVED) employé comme alias de colonne (avec ou sans
  // AS), alias de table ou nom de CTE : refusé avec le code d'Oracle 23ai pour chaque place.
  // Les mots qui ouvrent une clause (FROM, WHERE, UNION…) changent la structure de la requête
  // et relèvent des autres contrôles ; ON suit une table dans une jointure.
  // Nombre de parenthèses ouvertes avant le jeton k.
  depthAt(k) {
    let depth = 0;
    for (let m = 0; m < k; m++) depth += (this.isOp(m, "(") ? 1 : 0) - (this.isOp(m, ")") ? 1 : 0);
    return depth;
  }

  reservedNames() {
    const t = this.t;
    const word = (m) => this.word(m);
    const reserved = (m) => RESERVED.has(word(m)) && !STRUCTURE_WORDS.has(word(m));
    const hint = (m) => ` - ${word(m)} est un mot réservé d'Oracle : choisissez un autre nom, ` +
      `ou écrivez-le entre guillemets doubles ("${word(m)}")`;
    // START et CONNECT ne nomment pas non plus une colonne (sans guillemets).
    const clauseColumn = (m, name) => (name ? `ORA-03050: invalid identifier: "${word(m)}" is a reserved word` : "ORA-00936: missing expression") +
      ` - ${word(m)} ouvre la clause ${word(m) === "START" ? "START WITH" : "CONNECT BY"} : Oracle n'en fait pas un nom ` +
      `de colonne. Choisissez un autre nom (date_debut, debut…), ou écrivez-le partout entre guillemets doubles ("${word(m)}").`;
    // INSERT INTO t (colonnes), CREATE VIEW v (colonnes) : mot réservé, ORA-03050.
    const lead = this.isWord(0, "INSERT") && this.isWord(1, "INTO") ? 2
      : this.isWord(0, "CREATE") ? t.findIndex((x, m) => m < 6 && this.isWord(m, "VIEW")) + 1 : 0;
    const list = !lead ? -1 : this.isOp(lead + 1, "(") ? lead + 1 : this.isOp(lead + 1, ".") && this.isOp(lead + 3, "(") ? lead + 3 : -1;
    if (list > 0 && !this.isWord(list + 1, "SELECT", "WITH", "(")) {
      for (const [a, b] of this.splitTop(list + 1, this.matchParen(list, t.length) ?? list + 1)) {
        if (b - a === 1 && RESERVED.has(word(a))) {
          return `ORA-03050: invalid identifier: "${word(a)}" is a reserved word - une colonne de ce nom ne peut ` +
            `exister qu'entre guillemets doubles ("${word(a)}") : vérifiez le nom de la colonne.`;
        }
      }
    }
    for (let k = 0; k < t.length; k++) {
      // DELETE … WHERE start = 1 : opérande d'une instruction LMD.
      if (this.isWord(k, "START", "CONNECT") && this.isWord(k - 1, "WHERE", "AND", "OR", "NOT") &&
          !this.isWord(k + 1, "WITH", "BY") && !this.reading().selectOf(k)) return clauseColumn(k, false);
      // Argument ou opérande entre parenthèses : MAX(start), (start) = 5.
      if (this.isWord(k, "START", "CONNECT") && this.isOp(k - 1, "(") && this.isOp(k + 1, ")", ",") &&
          this.reading().selectOf(k)) return clauseColumn(k, false);
      // Nom de CTE : WITH nom [(colonnes)] AS (…), puis , nom [(colonnes)] AS (…).
      if (k > 0 && reserved(k) && (this.isWord(k - 1, "WITH", "RECURSIVE") || this.isOp(k - 1, ","))) {
        const after = this.isOp(k + 1, "(") ? this.matchParen(k + 1, t.length) : k;
        if (after !== null && this.isWord(after + 1, "AS") && this.isOp(after + 2, "(")) {
          return `ORA-00903: invalid table name${hint(k)}`;
        }
      }
      if (!this.isWord(k, "SELECT")) continue;
      const sel = this.selectAt(k);
      // Alias de colonne : « expr AS mot » ou « expr mot », mot en dernier dans l'élément.
      let a = k + 1;
      if (this.isWord(a, "DISTINCT", "UNIQUE", "ALL")) a++;
      // START et CONNECT, non réservés, ouvrent les clauses START WITH et CONNECT BY : Oracle
      // refuse ces alias (ORA-00970, ORA-00924).
      const clause = (m) => (this.isWord(m, "START") && !this.isWord(m + 1, "WITH")
        ? "ORA-00970: missing WITH keyword" : this.isWord(m, "CONNECT") && !this.isWord(m + 1, "BY")
          ? "ORA-00924: missing BY keyword" : null);
      const clauseHint = (m) => ` - ${word(m)} ouvre la clause ${word(m) === "START" ? "START WITH" : "CONNECT BY"} ` +
        `d'une requête hiérarchique : Oracle ne l'accepte pas comme alias. Choisissez un autre nom, ou écrivez-le ` +
        `entre guillemets doubles ("${word(m)}").`;
      // Alias lu comme l'ouverture d'une clause (« id start », « FROM e connect ») par la lecture.
      // À la place d'une expression (« SELECT id, start ») : ORA-00936 ; après un point : ORA-03050.
      for (const m of [sel.clauses.START, sel.clauses.CONNECT]) {
        if (m === undefined || !clause(m)) continue;
        if (this.isOp(m - 1, ".")) return clauseColumn(m, true);
        if ((t[m - 1].kind === "op" && !this.isOp(m - 1, ")")) ||
            this.isWord(m - 1, "SELECT", "DISTINCT", "UNIQUE", "WHERE", "AND", "OR", "NOT", "BY", "ON", "HAVING")) return clauseColumn(m, false);
        return `${clause(m)}${clauseHint(m)}`;
      }
      for (const [s, e] of this.splitTop(a, sel.first)) {
        const m = e - 1;
        if (e - s >= 2 && clause(m) && (this.isWord(m - 1, "AS") ||
            (!this.isWord(m - 1, "IS", "NOT") && (t[m - 1].kind !== "op" || this.isOp(m - 1, ")"))))) {
          return `${clause(m)}${clauseHint(m)}`;
        }
        if (e - s < 2 || !reserved(m)) continue;
        if (this.isWord(m - 1, "AS") ||
            (!this.isWord(m - 1, "IS", "NOT") && (t[m - 1].kind !== "op" || this.isOp(m - 1, ")")))) {
          return `ORA-00923: FROM keyword not found where expected${hint(m)}`;
        }
      }
      // Alias de table : un mot réservé juste après une table ou une table dérivée du FROM.
      const frm = sel.region("FROM");
      for (const { table } of sel.from) {
        // TABLE(…) : collection, pas un nom de table.
        if (table !== null && reserved(table) && !this.isOp(table + 1, "(")) return `ORA-00903: invalid table name${hint(table)}`;
      }
      for (const { after: m } of sel.from) {
        if (m !== null && m < frm[1] && clause(m)) return `${clause(m)}${clauseHint(m)}`;
      }
      for (const { start, after: m } of sel.from) {
        if (m === null || m >= frm[1] || !reserved(m) || this.isWord(m, "ON", "AS") ||
            (this.isWord(m, "WITH") && this.isWord(m + 1, "READ", "CHECK"))) continue;
        // Codes d'Oracle 23ai : après JOIN, le mot est lu comme une clause (ON ou USING
        // attendu) ; dans une sous-requête entre parenthèses, comme la fin de celle-ci.
        if (this.isWord(start - 1, "JOIN")) return `ORA-02000: missing ON or USING keyword${hint(m)}`;
        if (this.depthAt(k) > 0) return `ORA-00907: missing right parenthesis${hint(m)}`;
        return `ORA-03048: SQL reserved word '${word(m)}' is not syntactically valid following '${t[m - 1].text}'${hint(m)}`;
      }
    }
    return null;
  }

  // Opérateurs d'autres langages, refusés par Oracle avant toute autre analyse : % (lu comme un
  // caractère invalide, ORA-00911, selon ce qui le précède) et == ou === (ORA-00936 ; SQLite
  // accepte ==). Hors des chaînes : LIKE '%A%' reste permis.
  foreignOperators() {
    for (let m = 0; m < this.t.length; m++) {
      if (this.isOp(m, "%") && m > 0) {
        const { kind, text } = this.t[m - 1];
        const after = kind === "num" ? "<number>" : kind === "id" || kind === "qid" ? "<identifier>"
          : kind === "op" && text === ")" ? ")" : null;
        if (after === null) continue;
        return `ORA-00911: %: invalid character after ${after} - % n'est pas un opérateur d'Oracle : ` +
          "un pourcentage s'écrit comme une fraction (tarif * 0.5, ou tarif * 50 / 100), " +
          "le reste d'une division avec MOD(a, b).";
      }
      if (this.isOp(m, "~") && !this.isOp(m - 1, "!")) {
        return "ORA-00911: ~: invalid character after <identifier> - ~ n'est pas un opérateur d'Oracle : différent " +
          "s'écrit <> (ou !=).";
      }
      if (this.isOp(m, "^")) {
        return "ORA-00927: missing equal sign - ^ ne s'emploie sous Oracle que dans ^= (différent de, comme <>) : " +
          "une puissance s'écrit POWER(a, b).";
      }
      if (this.isOp(m, "==")) {
        return "ORA-00936: missing expression - l'égalité s'écrit avec un seul = en SQL " +
          "(== est l'opérateur d'autres langages).";
      }
    }
    return null;
  }

  // INSERT … VALUES (…) : une colonne n'y a pas de sens (ORA-00984), un nom entre guillemets
  // doubles compris ; une sous-requête garde les siennes. INSERT ALL | FIRST : VALUES lit la
  // requête source, ses colonnes y sont permises.
  valuesColumn() {
    for (const { start, end } of this.reading().statements) {
      if (!this.isWord(start, "INSERT") || this.isWord(start + 1, "ALL", "FIRST")) continue;
      for (let k = start; k < end; k++) {
        if (!this.isWord(k, "VALUES") || !this.isOp(k + 1, "(")) continue;
        const close = this.matchParen(k + 1, end);
        if (close === null) break;
        let m = k + 2;
        while (m < close) {
          if (this.isOp(m, "(") && (this.isSubquery(m) || (m > 0 && this.t[m - 1].kind === "id" &&
              !KEYWORDS.has(this.t[m - 1].upper)))) {
            // Sous-requête, ou arguments d'une fonction (CAST(x AS VARCHAR2(5 CHAR))…) : non lus.
            m = (this.matchParen(m, close) ?? close) + 1;
            continue;
          }
          const { kind, text, upper } = this.t[m];
          if (kind !== "id" && kind !== "qid") { m++; continue; }
          const next = this.notColumn(m, close);
          if (next !== null) { m = next; continue; }
          // Seul un nom isolé est une colonne : après « ( », « , » ou un opérateur, ni suivi d'une
          // chaîne (N'abc') ou d'une parenthèse (appel), ni séquence (s.NEXTVAL), ni UID.
          const before = this.t[m - 1];
          const alone = before.kind === "op" && before.text !== "." && !(m + 1 < close && this.t[m + 1].kind === "str") &&
            !this.isOp(m + 1, "(") && !(this.isOp(m + 1, ".") && this.isWord(m + 2, "NEXTVAL", "CURRVAL")) &&
            upper !== "UID";
          if (!alone) { m++; continue; }
          return "ORA-00984: column not allowed here - " + (kind === "qid"
            ? `entre guillemets doubles, ${text} désigne une colonne : une chaîne s'écrit entre apostrophes ` +
              `('${text.slice(1, -1)}').`
            : `${text} est lu comme une colonne : VALUES ne contient que des valeurs (constantes, expressions, ` +
              "sous-requêtes entre parenthèses). Pour copier des lignes d'une table, écrivez INSERT INTO … SELECT … FROM ….");
        }
        k = close;
      }
    }
    return null;
  }

  // Nom écrit sans guillemets (ou en majuscules entre guillemets) alors que l'objet ou la colonne
  // a été créé entre guillemets en casse mixte ("Col" : col, COL et "COL" désignent un autre nom,
  // ORA-00942 ou ORA-00904 sous Oracle). Prudent : rien n'est refusé quand la requête définit
  // ce nom (alias, WITH) ou quand le schéma a une table, une vue ou une colonne qui le porte.
  // Deux colonnes qui ne diffèrent que par la casse ("Nom" et NOM), visibles d'une même requête
  // SELECT : SQLite, qui ignore la casse, les confond pour un nom non qualifié (ambiguïté, ou
  // liaison à la mauvaise table dans une sous-requête corrélée) et dans une jointure naturelle.
  // Portée de chaque requête : les tables de son FROM, et pour une sous-requête (pas une table
  // dérivée ni un WITH) celles des requêtes qui l'englobent, ou la cible d'un UPDATE/DELETE.
  caseClash(mixed) {
    if (!this.schema) return null;
    const schema = this.schema();
    const exact = (x) => (this.known.has(`"${x}"`) ? x : x.toUpperCase());
    const tables = new Map(Object.keys(schema).map((x) => [exact(x), x]));
    const nameAt = (m) => {
      const { kind, text, upper } = this.t[m];
      return kind === "qid" && text.startsWith('"') ? text.slice(1, -1) : upper;
    };
    const q = this.reading();
    // Portée : tables du schéma, et unknown quand une relation a des colonnes inconnues ici
    // (table dérivée, WITH, même s'il porte le nom d'une table, relation hors du schéma).
    const ctes = new Set(q.ctes.map((c) => nameAt(c.name)));
    const scope = (rels) => {
      const level = { tables: [], unknown: false };
      for (const r of rels) {
        const table = r.table === null || r.table === undefined ? null : nameAt(r.table);
        if (table === null || r.schema !== null || ctes.has(table) || !tables.has(table)) level.unknown = true;
        else level.tables.push(tables.get(table));
      }
      return level;
    };
    const own = (sel) => scope(sel.from);
    const outside = scope(q.relations.filter((r) => !q.selectOf(r.start ?? r.at)));
    const columns = (level) => level.tables.flatMap((table) => schema[table].map((c) => exact(String(c))));
    const clash = (a, b) => `non simulé : deux colonnes dont les noms ne diffèrent que par la casse ("${a}" et ` +
      `"${b}") dans les tables d'une même requête - renommez l'une d'elles ou passez par une vue`;
    for (const sel of q.selects) {
      // Portées, de la plus proche à la plus lointaine.
      const levels = [own(sel)];
      for (let s = sel; q.blocks[q.blockOf(s.k)]?.kind === "sub";) {
        const parent = q.selectOf(s.k);
        if (!parent) { levels.push(outside); break; }
        levels.push(own(parent));
        s = parent;
      }
      const names = levels.map(columns);
      const unknown = levels.some((level) => level.unknown);
      // Alias de la requête (éléments du SELECT, relations du FROM) : des noms, pas des colonnes.
      const aliases = new Set(sel.items.map(([, , alias]) => alias).filter(Boolean).map((a) => a.replace(/"/g, "").toUpperCase()));
      const skip = new Set(sel.from.map((r) => r.alias).filter((x) => x !== null && x !== undefined));
      for (const [, end, alias] of sel.items) if (alias) { skip.add(end); skip.add(end + 1); }
      const order = sel.region("ORDER");
      for (let m = sel.k + 1; m < sel.end; m++) {
        if (q.selectOf(m) !== sel || skip.has(m) || this.isWord(m - 1, "AS")) continue;
        if (order && m >= order[0] && m < order[1] && aliases.has(nameAt(m).toUpperCase())) continue;
        if (this.isWord(m, "NATURAL")) {
          const near = names[0];
          const a = near.find((x, i) => near.some((y, k) => k !== i && x !== y && x.toUpperCase() === y.toUpperCase() &&
            mixed.has(x.toUpperCase())));
          if (a) return clash(a, near.find((y) => y !== a && y.toUpperCase() === a.toUpperCase()));
          continue;
        }
        if (!["id", "qid"].includes(this.t[m].kind) || this.isOp(m - 1, ".") || this.isOp(m + 1, ".")) continue;
        const name = nameAt(m);
        const upper = name.toUpperCase();
        if (!mixed.has(upper) || (!unknown && !names.some((level) => level.includes(name)))) continue;
        // SQLite lit le nom dans la plus proche portée qui l'a à la casse près ; Oracle, à la casse exacte.
        const level = names.find((cols) => cols.some((x) => x.toUpperCase() === upper));
        if (!level) continue;
        const other = level.find((x) => x !== name && x.toUpperCase() === upper);
        if (other !== undefined) return clash(other, name);
      }
    }
    return null;
  }

  caseOnlyNames() {
    if (!this.known?.size) return null;
    const mixed = new Map();
    for (const text of this.known) mixed.set(text.slice(1, -1).toUpperCase(), text);
    const n = this.t.length;
    const oracle = (m) => {
      const { kind, text, upper } = this.t[m];
      if (kind === "id") return KEYWORDS.has(upper) ? null : upper;
      if (kind === "qid" && text.startsWith('"') && text.length > 2) {
        const inner = text.slice(1, -1);
        return inner === inner.toUpperCase() ? inner : null;
      }
      return null;
    };
    // Deux colonnes des relations de l'instruction dont les noms ne diffèrent que par la casse
    // ("Nom" et NOM) : SQLite, qui ignore la casse, les confond (ambiguïté, jointure naturelle).
    const clash = this.caseClash(mixed);
    if (clash) return clash;
    const candidates = [];
    for (let m = 0; m < n; m++) {
      if (this.dropped.has(m) || this.isOp(m + 1, "(")) continue;
      const name = oracle(m);
      if (name !== null && mixed.has(name)) candidates.push(m);
    }
    if (!candidates.length) return null;
    const q = this.reading();
    const defined = new Set();
    // Nom d'Oracle du jeton m : exact entre guillemets, en majuscules sinon.
    const up = (m) => {
      if (m === null || m === undefined || !this.t[m]) return null;
      const { kind, text, upper } = this.t[m];
      return kind === "qid" && text.startsWith('"') ? text.slice(1, -1) : upper;
    };
    for (const sel of q.selects) {
      for (const [, , alias] of sel.items) if (alias) defined.add(alias.toUpperCase());
      for (const rel of sel.from) if (rel.alias !== null) defined.add(up(rel.alias));
    }
    for (const rel of q.relations) if (rel.alias !== null && rel.alias !== undefined) defined.add(up(rel.alias));
    for (const cte of q.ctes) {
      defined.add(up(cte.name));
      for (const c of cte.columns ?? []) defined.add(up(c));
    }
    const schema = this.schema ? this.schema() : {};
    const tables = new Set(q.relations.filter((r) => r.table !== null && r.table !== undefined).map((r) => r.table));
    // Colonnes des relations nommées par l'instruction, si le schéma les connaît toutes ;
    // sinon (table dérivée, relation inconnue) celles de tout le schéma.
    const used = [...tables].map((m) => up(m));
    const tableNames = new Set(Object.keys(schema).map((x) => (this.known.has(`"${x}"`) ? x : x.toUpperCase())));
    const own = used.length && used.every((x) => x !== null && tableNames.has(x));
    // Noms du schéma (SQLite : écrits comme à leur création) ; un nom absent de known a été créé
    // sans guillemets (ou en majuscules entre guillemets) : son nom d'Oracle est en majuscules.
    const oracleOf = (x) => (this.known.has(`"${x}"`) ? x : x.toUpperCase());
    const present = new Set(Object.keys(schema).map(oracleOf));
    for (const [table, cols] of Object.entries(schema)) {
      if (!own || used.includes(oracleOf(table))) for (const c of cols) present.add(oracleOf(String(c)));
    }
    for (const m of candidates) {
      const name = oracle(m);
      if (defined.has(name) || present.has(name)) continue;
      const hint = ` - ${mixed.get(name)} a été créé entre guillemets : ce nom s'écrit toujours entre ` +
        "guillemets doubles, avec la même casse";
      if (tables.has(m)) return `ORA-00942: table or view ${name} does not exist${hint}`;
      // Qualificatif (t.col) qui n'est ni un alias ni une relation : ORA-00904 "T"."COL".
      if (this.isOp(m + 1, ".")) {
        if (!["id", "qid"].includes(this.t[m + 2]?.kind) || (m > 0 && this.isOp(m - 1, "."))) continue;
        return `ORA-00904: "${name}"."${up(m + 2)}": invalid identifier${hint}`;
      }
      return `ORA-00904: "${name}": invalid identifier${hint}`;
    }
    return null;
  }

  // Identifiants entre guillemets avec des minuscules, inconnus là où ils sont employés.
  // Comme Oracle, les relations d'abord (ORA-00942), puis les colonnes (ORA-00904).
  unknownQuotedNames() {
    let names = null;
    const unknown = [];
    for (let m = 0; m < this.t.length; m++) {
      const { kind, text } = this.t[m];
      if (kind === "qid" && text.startsWith('"') && text.length >= 2 && !this.dropped.has(m)) {
        const inner = text.slice(1, -1);
        if (inner !== inner.toUpperCase()) {
          if (names === null) names = this.quotedNames();
          if (!names.visible(m) && !this.known?.has(text)) unknown.push(m);
        }
      }
    }
    const relation = unknown.find((m) => names.role[m] === "rel" && !this.isOp(m + 1, "."));
    if (relation !== undefined) {
      return `ORA-00942: table or view ${this.t[relation].text} does not exist - entre guillemets doubles, ` +
        "un nom respecte la casse ; les chaînes s'écrivent entre apostrophes ('…')";
    }
    const index = unknown.find((m) => names.role[m] === "idx");
    if (index !== undefined) {
      return `ORA-01418: specified index does not exist - ${this.t[index].text} : entre guillemets doubles, ` +
        "un nom respecte la casse ; les chaînes s'écrivent entre apostrophes ('…')";
    }
    if (unknown.length) {
      return `ORA-00904: ${this.t[unknown[0]].text}: invalid identifier - entre guillemets doubles, un identifiant ` +
        "respecte la casse ; les chaînes s'écrivent entre apostrophes ('…')";
    }
    return null;
  }

  // Blocs SELECT, l'un après l'autre (checkBlock).
  blocks() {
    for (let m = 0; m < this.t.length; m++) {
      const error = this.isWord(m, "SELECT") ? this.checkBlock(m) : null;
      if (error) return error;
    }
    return null;
  }

  // Schéma { table: [colonnes] }, null s'il n'est pas connu.
  declared() {
    return this.schema ? this.schema() : null;
  }

  // Message du premier contrôle qui refuse, ou null.
  runChecks() {
    for (const check of CHECKS) {
      const error = check(this);
      if (error) return error;
    }
    return null;
  }
}

// Contrôles, dans l'ordre où Oracle refuse : une requête qui a deux fautes montre la même erreur
// que lui. D'abord ce qui se lit sans connaître les tables, puis les noms, les types et les blocs.
const CHECKS = [
  (c) => c.intervalError(),          // lu avec les jetons, avant la syntaxe qui suit
  checkSyntax,
  (c) => c.foreignOperators(),       // % et == d'autres langages
  checkWithPlace,
  checkClauses,
  checkRecursive,
  (c) => c.schemaPrefix(),
  (c) => c.trimForms(),
  (c) => c.reservedNames(),
  (c) => c.unknownQuotedNames(),
  (c) => c.caseOnlyNames(),
  (c) => c.functionCalls(),
  checkWindows,
  checkAggregates,                   // avant les noms et les types
  (c) => c.valuesColumn(),
  (c) => c.hierarchyClauses(),
  (c) => checkJoins(c, c.declared()),
  (c) => checkTypes(c, c.declared()),
  (c) => checkNames(c, c.declared()),
  (c) => (c.schema ? c.aliasMisuse(c.schema()) : null),
  (c) => c.blocks(),
];

// Erreur d'Oracle pour un objet préfixé d'un schéma inexistant (schema, name : texte des
// jetons, entre guillemets ou non) ; created : l'objet est celui que crée l'instruction
// ("role" : message de CREATE VIEW IF NOT EXISTS).
export function schemaPrefixError(schema, name, created) {
  const norm = (s) => (s.startsWith('"') ? s.slice(1, -1) : s.toUpperCase());
  const hint = " - le préfixe de schéma n'est pas simulé : les tables du TD sont dans votre propre " +
    "schéma, nommez-les sans préfixe";
  if (created === "role") return `ORA-01917: user or role '${norm(schema)}' does not exist${hint}`;
  return created
    ? `ORA-01918: user '${norm(schema)}' does not exist${hint}`
    : `ORA-00942: table or view "${norm(schema)}"."${norm(name)}" does not exist${hint}`;
}

// Message d'erreur Oracle (ORA-… + explication) si la requête serait refusée par Oracle
// alors que SQLite l'accepterait ; null sinon. Appelé avant l'exécution.
// known : noms entre guillemets (avec leurs guillemets, "Tq") créés avec cette casse par une
// session (oracle-session.js) ; acceptés comme ceux que la requête définit elle-même.
// schema : fonction qui renvoie { table: [colonnes] } (schemaOf), pour distinguer un alias de
// colonne d'une vraie colonne ; sans elle, l'emploi des alias hors de leurs clauses n'est pas
// contrôlé.
export function checkOracle(sql, known = null, schema = null) {
  sql = joinOperators(sql);
  // ROLLUP, CUBE, GROUPING SETS : contrôlés sur la liste de leurs expressions (oracle-grouping.js).
  const empty = emptyGrouping(sql);
  if (empty) return empty;
  const checker = new Checker(flattenGrouping(unwrapGroupBy(withoutNullTreatment(sql))));
  checker.known = known instanceof Set ? known : null;
  checker.schema = typeof schema === "function" ? schema : null;
  return checker.runChecks();
}
