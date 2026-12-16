// oracle-joins.js - colonnes fusionnées par une jointure USING ou NATURAL, lues comme Oracle 23ai.
//
// T1 JOIN T2 USING (c) et T1 NATURAL JOIN T2 (colonnes communes) ne gardent qu'une colonne c,
// sans table : dans tout le bloc (liste, WHERE, GROUP BY, ORDER BY, ON d'une jointure suivante,
// sous-requête corrélée), Oracle refuse T1.c, T2.c et T1.* (ORA-25154 pour USING, ORA-25155
// pour NATURAL) ; si la table qualifiée est prise dans une jointure à gauche (T1 JOIN T2 … JOIN
// T3 USING (c)), il ne la trouve plus : ORA-00904 "T1"."C". La jointure la plus extérieure qui
// fusionne la colonne décide. SQLite, lui, accepte ces colonnes qualifiées.
//   checkJoins (contrôle strict, appelé par checkOracle ; schéma requis pour NATURAL).
// Tests : scripts/test-oracle-joins.mjs ; sous Oracle, sonde « USING et NATURAL ».

// Nom d'un identifiant tel qu'Oracle le range.
function nameAt(r, k) {
  const [kind, text] = r.t[k];
  return kind === "qid" && text.startsWith('"') ? text.slice(1, -1) : text.toUpperCase();
}

// Jointures USING ou NATURAL d'une requête : { using, merged (noms), left (relations de
// l'opérande gauche), right (relation de droite), from (début de la jointure) }. Une relation
// est { name (alias, sinon nom de table), table (nom de table ou null), item }. Colonnes d'une
// jointure NATURAL inconnues (table hors schéma, table dérivée) : jointure ignorée.
function joinsOf(r, sel, columns) {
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

export function checkJoins(r, schema) {
  const reading = r.reading();
  const tables = schema ? Object.fromEntries(Object.entries(schema).map(([n, c]) => [n.toUpperCase(), c.map((x) => x.toUpperCase())])) : {};
  const ctes = new Set(reading.ctes.map((c) => nameAt(r, c.name)));
  const columns = (table) => (ctes.has(table) ? null : tables[table] ?? null);
  const t = r.t;
  for (const sel of reading.selects) {
    const joins = joinsOf(r, sel, columns);
    if (!joins.length) continue;
    const names = new Set(sel.from.map((i) => (i.alias !== null ? nameAt(r, i.alias) : i.table !== null ? nameAt(r, i.table) : null)));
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
        if (m < j.from && sel.ons.some(([a, b]) => m >= a && m < b)) continue;   // ON d'une jointure antérieure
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
