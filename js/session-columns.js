// session-columns.js - colonnes d'un CREATE TABLE … AS SELECT ou d'une vue : nom, origine et type, comme Oracle
// (types d'une expression : result-types.js).

import { readExpression } from "./expression-reading.js";
import { joinStarColumns } from "./oracle-headers.js";
import { copyOf, resultTypes } from "./result-types.js";
import { fail, SessionError } from "./session-errors.js";
import { unquote, find, family } from "./session-names.js";
import { parseType } from "./session-parser.js";
import { KEYWORDS } from "./sql-tokens.js";

const DUAL = { key: "DUAL", name: "DUAL", cols: [{ key: "DUMMY", name: "DUMMY", type: "VARCHAR2", size: 1, precision: null, scale: null }] };
// Calculées par Oracle dès la compilation quand leurs arguments sont constants.
const CONSTANT_CALLS = ["UPPER", "LOWER", "INITCAP", "TRIM", "LTRIM", "RTRIM", "SUBSTR", "LPAD", "RPAD", "REPLACE", "CONCAT",
  "TO_CHAR", "LENGTH", "INSTR", "ROUND", "TRUNC", "ABS", "MOD", "POWER", "SIGN", "CEIL", "FLOOR", "SQRT", "TO_NUMBER", "NVL", "COALESCE"];
// Colonne recopiée d'une table ou d'une vue : son type, et son NOT NULL s'il est déclaré (pas celui d'une
// clé primaire, ni du côté complété d'une jointure externe : relevé sous Oracle). Dans une vue, le
// dictionnaire confond NOT NULL déclaré et clé primaire de la table de base : null. empty : colonne d'une vue
// qui vaut NULL + 1, refusée dans une table comme l'expression elle-même.
function recopiedColumn([table, col, outer]) {
  const declared = () => table.cons.some((c) => c.notnull && c.cols[0] === col.key);
  const notNull = outer ? false : table.cons ? declared() : col.notNull ? null : false;
  return notNull === null ? null : { ...copyOf(col), notNull, ...(col.empty ? { empty: true } : {}) };
}

export class ColumnReader {
  constructor(session) {
    this.session = session;
    this.catalog = session.catalog;
  }

  // Éléments de la liste d'un SELECT simple (sans opérateur ensembliste) : { start, end, alias,
  // origin, column } ; origin : [table, colonne, côté complété] quand l'élément n'est qu'une
  // colonne d'une table ou d'une vue du FROM ; côté complété : la table est du côté que complète
  // une jointure externe (ses NOT NULL ne passent pas, relevé sous Oracle). null (non simulé)
  // pour une requête composée (UNION…), un FROM avec une table dérivée, une table hors de la
  // session (dictionnaire) ou une jointure USING ou NATURAL que joinStarColumns ne lit pas ;
  // sources.joined : colonnes de * de cette jointure, dont les colonnes communes (joinedAt).
  selectItems(p) {
    const select = p.k;
    if (!p.isWord(select, "SELECT")) return null;
    for (let m = select, depth = 0; m < p.end; m++) {
      depth += (p.isOp(m, "(") ? 1 : 0) - (p.isOp(m, ")") ? 1 : 0);
      if (depth === 0 && p.isWord(m, "UNION", "INTERSECT", "MINUS", "EXCEPT")) return null;
    }
    const query = p.selectAt(select);
    let first = select + 1;
    if (p.isWord(first, "DISTINCT", "ALL", "UNIQUE")) first++;
    const region = query.region("FROM");
    if (!region) return null;
    let joined = null;
    for (let m = region[0], depth = 0; m < region[1]; m++) {
      depth += (p.isOp(m, "(") ? 1 : 0) - (p.isOp(m, ")") ? 1 : 0);
      if (depth === 0 && p.isWord(m, "USING", "NATURAL")) {
        joined = joinStarColumns(p.text(select, p.end), this.catalog.catalogColumns());
        if (!joined) return null;
        break;
      }
    }
    const sources = [];   // [nom dans la requête, table, côté complété], dans l'ordre du FROM
    for (const rel of query.from) {
      if (rel.table === null || rel.schema !== null) return null;
      const name = unquote(p.t[rel.table].text);
      const table = find(this.catalog.tables, name) ?? find(this.catalog.views, name) ?? (name.toUpperCase() === "DUAL" ? DUAL : null);
      if (!table) return null;
      // Mot de jointure devant la relation : LEFT / RIGHT / FULL [OUTER] JOIN.
      let w = rel.start - 1;
      if (p.isWord(w, "JOIN")) {
        w--;
        if (p.isWord(w, "OUTER")) w--;
        // a, b RIGHT JOIN c : Oracle lit a, (b RIGHT JOIN c), SQLite (a, b) RIGHT JOIN c ; non simulé.
        if (p.isWord(w, "RIGHT", "FULL") && query.from.some((x) => x.start < rel.start && p.isOp(x.start - 1, ","))) return null;
        if (p.isWord(w, "RIGHT", "FULL")) for (const s of sources) s[2] = true;
      }
      const outer = p.isWord(rel.start - 1, "JOIN") && (p.isWord(rel.start - 2, "LEFT", "FULL") ||
        (p.isWord(rel.start - 2, "OUTER") && p.isWord(rel.start - 3, "LEFT", "FULL")));
      const alias = rel.alias === null ? table.key : unquote(p.t[rel.alias].text).toUpperCase();
      sources.push([alias, table, outer]);
    }
    sources.joined = joined;
    const items = [];
    const expand = (list) => {
      for (const s of list) {
        for (const col of s[1].cols) items.push({ origin: [s[1], col, s[2]], column: col, alias: null });
      }
    };
    for (const [x, y] of p.splitTop(first, query.first)) {
      if (y - x === 1 && p.isOp(x, "*")) {
        if (!joined) { expand(sources); continue; }
        for (const c of joined) {
          const origin = this.joinedAt(c, sources);
          if (!origin) return null;
          items.push({ origin, column: origin[1], alias: null });
        }
        continue;
      }
      if (y - x === 3 && p.isOp(x + 1, ".") && p.isOp(x + 2, "*")) {
        const named = sources.filter(([n]) => n === unquote(p.t[x].text).toUpperCase());
        if (named.length !== 1) return null;
        expand(named);
        continue;
      }
      let end = y;
      let alias = null;
      const last = p.t[y - 1];
      if (y - x >= 2 && ["id", "qid"].includes(last.kind) &&
          !(last.kind === "id" && KEYWORDS.has(last.upper) && !p.isWord(y - 2, "AS")) &&
          (p.isWord(y - 2, "AS") || (["id", "qid", "num", "str"].includes(p.t[y - 2].kind) || p.isOp(y - 2, ")")))) {
        alias = last.kind === "qid" ? last.text.slice(1, -1) : last.upper;
        end = p.isWord(y - 2, "AS") ? y - 2 : y - 1;
      }
      const origin = this.columnAt(p, x, end, sources);
      items.push({ start: x, end, alias, origin, column: origin?.[1] ?? null,
        name: (end - x === 1 && ["id", "qid"].includes(p.t[x].kind)) || (end - x === 3 && p.isOp(x + 1, ".")) });
    }
    items.sources = sources;
    return items;
  }

  // Type d'une colonne de vue qui rend telle quelle une colonne de sa requête, (c) ou +c, avec son NOT NULL ;
  // null pour une autre expression. Sous ROLLUP, CUBE ou GROUPING SETS, les sous-totaux la rendent nullable.
  bareColumn(p, item, sources) {
    if (item.origin || p.t.slice(p.k, p.end).some((_, i) => p.isWord(p.k + i, "ROLLUP", "CUBE", "GROUPING"))) return null;
    let node = readExpression(p, item.start, item.end);
    while (node.kind === "sign" && node.sign === "+") node = node.operand;
    const origin = node.kind === "name" ? this.columnAt(p, node.start, node.end, sources) : null;
    if (!origin) return null;
    const [table, col, completed] = origin;
    return { ...copyOf(col), notNull: !completed && (table.cons ? this.catalog.notNull(table, col.key) : Boolean(col.notNull)),
      ...(col.empty ? { empty: true } : {}) };
  }

  // [table, colonne, côté complété] si [x, y) n'est qu'une colonne (col ou alias.col) d'une
  // source du FROM (le nom de la table n'est plus utilisable quand elle a un alias).
  columnAt(p, x, y, sources) {
    let qualifier = null;
    if (y - x === 3 && p.isOp(x + 1, ".")) {
      qualifier = unquote(p.t[x].text).toUpperCase();
      x += 2;
    }
    if (y - x !== 1 || !["id", "qid"].includes(p.t[x].kind)) return null;
    const merged = qualifier === null && sources.joined?.find((c) => c.merged && c.name.toUpperCase() === unquote(p.t[x].text).toUpperCase());
    if (merged) return this.joinedAt(merged, sources);
    for (const [alias, table, outer] of sources) {
      const col = find(table.cols, unquote(p.t[x].text));
      if (col && (qualifier === null || qualifier === alias)) return [table, col, outer];
    }
    return null;
  }

  // [table, colonne, côté complété] d'une colonne de joinStarColumns, null si sa relation manque.
  // Fusionnée par FULL JOIN, elle est calculée : un nombre perd sa précision, un texte est un
  // VARCHAR2 de la plus grande taille, sauf deux CHAR de même taille ; jamais NOT NULL.
  joinedAt({ name, source, full }, sources) {
    const at = (relation) => {
      const found = sources.find(([alias]) => alias === relation.toUpperCase());
      const col = found && find(found[1].cols, name);
      return col ? [found[1], col, found[2]] : null;
    };
    const origin = at(source);
    if (!origin || !full) return origin;
    const left = at(full)?.[1], [table, col] = origin;
    if (!left) return null;
    if (col.type === "NUMBER") return [table, { ...col, precision: null, scale: null }, true];
    if (col.size === null || (col.type === left.type && col.size === left.size)) return [table, col, true];
    return [table, { ...col, type: "VARCHAR2", size: Math.max(col.size, left.size ?? 0) }, true];
  }

  // Type que donne Oracle 23ai à une colonne de CREATE TABLE … AS ou d'une vue, null s'il n'est pas
  // simulé : une colonne recopie le sien (recopiedColumn), une expression suit les règles de
  // result-types.js, sans NOT NULL.
  columnType(p, item, sources) {
    if (item.origin) return recopiedColumn(item.origin);
    const constants = new Map();
    const typeOf = resultTypes({
      family,
      column: (node) => {
        const origin = node.kind === "name" ? this.columnAt(p, node.start, node.end, sources) : null;
        return origin ? recopiedColumn(origin) : undefined;
      },
      constant: (node) => {   // lue une fois par portion : elle s'exécute
        const key = `${node.start},${node.end}`;
        if (!constants.has(key)) constants.set(key, this.constantText(p, node.start, node.end));
        return constants.get(key);
      },
      cast: ({ type: [start, end] }) => {
        const spec = p.sub(start, end), type = parseType(spec);
        return spec.done() ? copyOf(type) : null;
      },
      subquery: (node) => {
        if (!p.isWord(node.start, "SELECT")) return null;
        const sub = p.sub(node.start, node.end), items = this.selectItems(sub);
        return items?.length === 1 ? this.columnType(sub, items[0], items.sources) : null;
      },
    });
    return typeOf(readExpression(p, item.start, item.end));
  }

  // Valeur en texte d'une expression constante (littéraux et CONSTANT_CALLS), qu'Oracle calcule à la
  // compilation : null pour NULL, undefined si l'expression n'est pas constante.
  constantText(p, start, end) {
    for (let m = start; m < end; m++) {
      if (p.t[m].kind === "qid") return undefined;
      if (p.t[m].kind !== "id" || p.isWord(m, "NULL")) continue;
      if (p.isWord(m, "DATE") && p.t[m + 1]?.kind === "str") continue;
      if (p.isWord(m, "FROM", "LEADING", "TRAILING", "BOTH")) continue;
      if (!p.isOp(m + 1, "(") || !CONSTANT_CALLS.includes(p.t[m].upper)) return undefined;
    }
    const query = `SELECT '' || (${p.text(start, end)}) FROM dual`;
    try {
      const value = this.session.asOracle(query, () => query, (message) => message).rows[0][0];
      return value === null || value === "" ? null : String(value);
    } catch (e) {
      if (e instanceof SessionError && !e.interrupted) return undefined;
      throw e;
    }
  }
}
