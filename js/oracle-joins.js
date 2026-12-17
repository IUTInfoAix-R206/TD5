// oracle-joins.js - colonnes fusionnées par une jointure USING ou NATURAL, lues comme Oracle 23ai.
//
// T1 JOIN T2 USING (c) et T1 NATURAL JOIN T2 (colonnes communes) ne gardent qu'une colonne c,
// sans table : dans tout le bloc (liste, WHERE, GROUP BY, ORDER BY, ON d'une jointure suivante,
// sous-requête corrélée), Oracle refuse T1.c, T2.c et T1.* (ORA-25154 pour USING, ORA-25155
// pour NATURAL) ; si la table qualifiée est prise dans une jointure à gauche (T1 JOIN T2 … JOIN
// T3 USING (c)), il ne la trouve plus : ORA-00904 "T1"."C". La jointure la plus extérieure qui
// fusionne la colonne décide. SQLite, lui, accepte ces colonnes qualifiées.
//   checkJoins (contrôle strict, appelé par checkOracle ; schéma requis pour NATURAL).
// USING (c) : c absente d'un côté → ORA-00904 "T2"."C" ; deux fois à gauche → ORA-00918.
// Ordre des colonnes de * : Headers.joinColumns (oracle-compat.js).
// Tests : scripts/test-oracle-joins.mjs ; sous Oracle, sonde « USING et NATURAL ».
import { rewriteNestedJoins } from "./oracle-types.js";

// Nom d'un identifiant tel qu'Oracle le range.
function nameAt(r, k) {
  const [kind, text] = r.t[k];
  return kind === "qid" && text.startsWith('"') ? text.slice(1, -1) : text.toUpperCase();
}

// Refus d'Oracle pour la colonne c de USING : [message] ou []. Côté droit d'abord, comme Oracle ;
// une colonne présente trois fois ou plus à gauche est acceptée (relevé sous Oracle 23ai).
function usingError(c, chain, left, right, own, columns) {
  const has = (cols) => cols.some((x) => x.toUpperCase() === c.toUpperCase());
  const absent = (who, shown) => [`ORA-00904: ${who}"${c}": invalid identifier - USING (${c}) demande une colonne ${c} ` +
    `des deux côtés de la jointure, et ${shown} n'en a pas : si les colonnes ont des noms différents, écrivez ` +
    "JOIN … ON a.col1 = b.col2."];
  if (!has(own)) return absent(`"${right.name}".`, right.name);
  if (!has(left)) return chain.length === 1 ? absent(`"${chain[0].name}".`, chain[0].name) : absent("", "la partie gauche");
  if (left.filter((x) => x === c).length !== 2) return [];
  const owners = chain.filter((rel) => columns(rel.table).includes(c));
  const where = owners.length === 2 ? ` - appears in ${owners[0].table} and ${owners[1].table}` : "";
  return [`ORA-00918: ${c}: column ambiguously specified${where} - la partie gauche de la jointure a déjà deux colonnes ` +
    `${c}, USING (${c}) ne sait pas laquelle prendre : écrivez JOIN ${right.name} ON … avec la table voulue devant ${c}, ` +
    "ou reliez aussi les premières tables par USING."];
}

// Jointures USING ou NATURAL d'une requête : { using, merged (noms), left (relations de
// l'opérande gauche), right (relation de droite), from (début de la jointure) }. Une relation
// est { name (alias, sinon nom de table), table (nom de table ou null), item }. Colonnes d'une
// jointure NATURAL inconnues (table hors schéma, table dérivée) : jointure ignorée. errors reçoit
// le refus d'un USING dont une colonne manque d'un côté (ORA-00904) ou est double à gauche (ORA-00918).
function joinsOf(r, sel, columns, errors) {
  const out = [];
  let chain = [], left = null;   // left : colonnes de l'opérande gauche (une fusionnée compte une fois), null si inconnues
  const count = (cols, c) => cols.filter((x) => x === c).length;
  for (const item of sel.from) {
    const rel = {
      name: item.alias !== null ? nameAt(r, item.alias) : item.table !== null ? nameAt(r, item.table) : null,
      table: item.table !== null && item.schema === null ? nameAt(r, item.table) : null, item,
    };
    const own = rel.table === null ? null : columns(rel.table);
    if (item === sel.from[0] || r.isOp(item.start - 1, ",")) { chain = [rel]; left = own && [...own]; continue; }
    let j = item.start - 1;
    while (j > 0 && !r.isOp(j, ",") && r.isWord(j, "JOIN", "INNER", "LEFT", "RIGHT", "FULL", "OUTER", "NATURAL", "CROSS")) j--;
    const natural = r.isWord(j + 1, "NATURAL");
    const after = item.alias !== null ? item.alias + 1 : item.after;
    let merged = null;
    if (r.isWord(after, "USING") && r.isOp(after + 1, "(")) {
      merged = [];
      for (let m = after + 2; m < r.t.length && !r.isOp(m, ")"); m++) if (["id", "qid"].includes(r.t[m][0])) merged.push(nameAt(r, m));
      if (left && own) for (const c of merged) errors.push(...usingError(c, chain, left, rel, own, columns));
      // Colonne présente deux fois à gauche : USING est ambigu (ORA-00918), jointure ignorée ici.
      if (left && merged.some((c) => count(left, c) > 1)) merged = null;
    } else if (natural && left && own) {
      // Oracle ne joint que sur les colonnes présentes une seule fois à gauche.
      merged = own.filter((c) => count(left, c) === 1);
    }
    if (merged) out.push({ using: !natural, merged, left: [...chain], right: rel, from: j + 1 });
    chain.push(rel);
    left = left && own ? [...left, ...own.filter((c) => !(merged ?? []).includes(c))] : null;
  }
  return out;
}

const JOIN_WORDS = ["JOIN", "INNER", "LEFT", "RIGHT", "FULL", "OUTER", "NATURAL", "CROSS"];
const NOT_ALIAS = new Set([...JOIN_WORDS, "ON", "USING", "WHERE", "GROUP", "ORDER", "HAVING", "UNION", "MINUS",
  "INTERSECT", "EXCEPT", "FETCH", "OFFSET", "CONNECT", "START"]);

// Relations d'une jointure entre parenthèses, ( a [x] JOIN b [y] USING (…) … ) : la même forme
// que sel.from ({ start, schema, table, open, after, alias }), ses groupes imbriqués et ses
// conditions ON ([début, fin[) ; null si
// le groupe n'est pas une suite de jointures (table dérivée, autre forme).
function groupItems(r, open, close) {
  if (r.isWord(open + 1, "SELECT", "WITH")) return null;
  const items = [], groups = [], ons = [];
  let m = open + 1;
  for (;;) {
    let item;
    if (r.isOp(m, "(")) {
      const c = r.matchParen(m, close);
      if (c === null) return null;
      const inner = groupItems(r, m, c);
      if (!inner) return null;
      groups.push(...inner.groups, inner.items);
      ons.push(...inner.ons);
      item = { start: m, schema: null, table: null, open: m, after: c + 1, alias: null };
    } else if (["id", "qid"].includes(r.t[m]?.[0]) && !NOT_ALIAS.has(r.t[m][1].toUpperCase())) {
      let k = m;
      while (r.isOp(k + 1, ".") && ["id", "qid"].includes(r.t[k + 2]?.[0])) k += 2;
      item = { start: m, schema: k > m ? k - 2 : null, table: k, open: null, after: k + 1, alias: null };
    } else return null;
    const a = item.after;
    if (["id", "qid"].includes(r.t[a]?.[0]) && !NOT_ALIAS.has(r.t[a][1].toUpperCase())) item.alias = a;
    items.push(item);
    // Condition ON ou USING jusqu'au mot de jointure suivant (premier niveau) ou à la fin.
    const cond = item.alias !== null ? item.alias + 1 : a;
    let k = cond, depth = 0;
    for (; k < close; k++) {
      if (r.isOp(k, "(")) depth++;
      else if (r.isOp(k, ")")) depth--;
      else if (depth === 0 && r.isWord(k, ...JOIN_WORDS)) break;
    }
    if (r.isWord(cond, "ON")) ons.push([cond + 1, k]);
    if (k >= close) break;
    while (k < close && r.isWord(k, ...JOIN_WORDS)) k++;
    if (k >= close) return null;
    m = k;
  }
  return items.length > 1 ? { items, groups, ons } : null;
}

export function checkJoins(r, schema) {
  // a JOIN b JOIN c USING (k) ON … : lu comme a JOIN (b JOIN c USING (k)) ON …, comme Oracle.
  const nested = rewriteNestedJoins(r.src);
  if (nested !== r.src) return checkJoins(new r.constructor(nested), schema);
  const reading = r.reading();
  const tables = schema ? Object.fromEntries(Object.entries(schema).map(([n, c]) => [n.toUpperCase(), c.map((x) => x.toUpperCase())])) : {};
  const ctes = new Set(reading.ctes.map((c) => nameAt(r, c.name)));
  const columns = (table) => (ctes.has(table) ? null : tables[table] ?? null);
  const t = r.t;
  for (const sel of reading.selects) {
    const errors = [];
    const joins = joinsOf(r, sel, columns, errors);
    // Jointures entre parenthèses du FROM : mêmes règles, relations du groupe.
    const groups = [], ons = [...sel.ons];
    for (const item of sel.from) {
      if (item.open === null || item.open === undefined) continue;
      const close = reading.match(item.open);
      const g = close >= 0 ? groupItems(r, item.open, close) : null;
      if (g) { groups.push(...g.groups, g.items); ons.push(...g.ons); }
    }
    for (const from of groups) joins.push(...joinsOf(r, { from }, columns, errors));
    if (errors.length) return errors[0];
    if (!joins.length) continue;
    const names = new Set([...sel.from, ...groups.flat()].map((i) => (i.alias !== null ? nameAt(r, i.alias) : i.table !== null ? nameAt(r, i.table) : null)));
    for (let m = 0; m < t.length - 2; m++) {
      if (!["id", "qid"].includes(t[m][0]) || !r.isOp(m + 1, ".") || (m > 0 && r.isOp(m - 1, "."))) continue;
      const q = nameAt(r, m);
      if (!names.has(q)) continue;
      // Le qualificatif désigne une relation de ce bloc : pas de requête plus intérieure qui
      // déclare ce nom, et m dans ce bloc ou dans ses sous-requêtes.
      let owner = reading.selectOf(m);
      while (owner && owner !== sel && !owner.from.some((i) => (i.alias !== null ? nameAt(r, i.alias) : i.table !== null ? nameAt(r, i.table) : null) === q)) {
        owner = reading.selectOf(owner.k);
      }
      if (owner !== sel) continue;
      const star = r.isOp(m + 2, "*");
      if (!star && !["id", "qid"].includes(t[m + 2][0])) continue;
      const c = star ? null : nameAt(r, m + 2);
      for (const j of [...joins].reverse()) {
        if (m < j.from && ons.some(([a, b]) => m >= a && m < b)) continue;   // ON d'une jointure antérieure
        if (c !== null && !j.merged.includes(c)) continue;
        if (c === null && !j.merged.length) continue;
        const inLeft = j.left.some((x) => x.name === q), inRight = j.right.name === q;
        if (!inLeft && !inRight) continue;
        if (inLeft && j.left.length > 1) {
          // t.* : Oracle cite la première colonne fusionnée de t.
          const rel = j.left.find((x) => x.name === q);
          const cc = c ?? (rel.table && columns(rel.table) ? j.merged.find((x) => columns(rel.table).includes(x)) : j.merged[0]);
          if (cc === undefined) continue;
          return `ORA-00904: "${q}"."${cc}": invalid identifier - ${cc} est fusionnée par la jointure ` +
            `${j.using ? `USING (${j.merged.join(", ")})` : "NATURAL"} avec ce qui la précède : elle n'appartient plus à ${q}, ` +
            `écrivez-la sans préfixe (${cc}).`;
        }
        const list = j.merged.join(", ");
        const what = star ? `${q}.* contient ${list}` : c;
        const fix = `la jointure n'en garde qu'une, sans table : écrivez ${star ? "les colonnes une à une, " : ""}${star ? list : c} sans préfixe.`;
        return j.using
          ? `ORA-25154: column part of USING clause cannot have qualifier - ${what}, colonne de USING (${list}) : ${fix}`
          : `ORA-25155: column used in NATURAL join cannot have qualifier - ${what}, ` +
            `${star && j.merged.length > 1 ? "colonnes communes" : "colonne commune"} aux tables de NATURAL JOIN : ${fix}`;
      }
    }
  }
  return null;
}
