// oracle-names.js - noms des colonnes qu'une requête rend, lus comme Oracle 23ai.
//
// Table dérivée ou requête du WITH (sans liste de colonnes) dont deux colonnes portent le même
// nom : Oracle l'accepte tant que ce nom n'est pas cité ; cité (T.c, ou c seul quand elle est la
// seule relation d'une requête qui n'est dans aucune autre), il le refuse : ORA-00904 si les colonnes viennent de * (SELECT * FROM a JOIN b),
// ORA-00918 si elles sont écrites (a.k, b.k ; a.*, b.* ; k x, v x). SQLite renomme la seconde
// (k:1) et lit la première.
// ORDER BY d'une opération ensembliste (UNION, INTERSECT, MINUS) : Oracle n'y connaît que les noms
// (ou alias) des colonnes de la première requête, et leurs numéros. Un autre nom, un nom qualifié
// (ORA-00904) ou une expression (ORA-01785) est refusé ; SQLite accepte aussi les noms des autres
// branches.
//   checkNames (contrôle strict, appelé par checkOracle ; schéma requis pour développer *).
// Tests : scripts/test-oracle-names.mjs ; sous Oracle, sonde « Noms de colonnes ».

const SET_OPS = ["UNION", "INTERSECT", "MINUS", "EXCEPT"];
const PSEUDO = new Set(["NULL", "SYSDATE", "SYSTIMESTAMP", "CURRENT_DATE", "CURRENT_TIMESTAMP", "USER", "UID",
  "LEVEL", "ROWNUM", "TRUE", "FALSE"]);
const isName = (r, k) => ["id", "qid"].includes(r.t[k]?.[0]);

// Nom d'un identifiant tel qu'Oracle le range.
function nameAt(r, k) {
  const [kind, text] = r.t[k];
  return kind === "qid" && text.startsWith('"') ? text.slice(1, -1) : text.toUpperCase();
}

const relName = (r, i) => (i.alias !== null ? nameAt(r, i.alias) : i.table !== null ? nameAt(r, i.table) : null);

export function checkNames(r, schema) {
  const reading = r.reading();
  const t = r.t;
  const tables = schema
    ? Object.fromEntries(Object.entries(schema).map(([n, c]) => [n.toUpperCase(), c.map((x) => x.toUpperCase())]))
    : {};
  // Élément du WITH que désigne le nom n à la position p : celui du bloc englobant le plus proche
  // qui le déclare (chaque WITH a sa portée), ou null.
  const cteAt = (n, p) => {
    const ancestors = new Set();
    for (let b = reading.blockOf(p); b >= 0; b = reading.blocks[b].parent) ancestors.add(b);
    let best = null;
    for (const c of reading.ctes) {
      if (nameAt(r, c.name) !== n || c.body === p - 1) continue;
      const b = reading.blockOf(c.name);
      if (ancestors.has(b) && (best === null || b > reading.blockOf(best.name))) best = c;
    }
    return best;
  };
  const selectAt = (k) => reading.selects.find((s) => s.k === k) ?? null;
  // Requête SELECT (1re branche) d'un corps qui commence en k (SELECT, ou WITH … SELECT : inconnu).
  const bodySelect = (k) => (r.isWord(k, "SELECT") ? selectAt(k) : null);

  // Colonnes d'une relation du FROM : [noms] ou null (inconnues).
  const relationColumns = (item, depth) => {
    if (item.open !== null) {
      const sel = bodySelect(item.open + 1);
      const out = sel && outputs(sel, depth + 1);
      return out && out.every((o) => o.name !== null) ? out.map((o) => o.name) : null;
    }
    if (item.table === null || item.schema !== null) return null;
    const name = nameAt(r, item.table);
    const cte = cteAt(name, item.table);
    if (cte) {
      if (cte.columns.length) return cte.columns.map((m) => nameAt(r, m));
      const sel = bodySelect(cte.body + 1);
      const out = sel && outputs(sel, depth + 1);
      return out && out.every((o) => o.name !== null) ? out.map((o) => o.name) : null;
    }
    return tables[name] ?? null;
  };

  // Colonnes rendues par une requête SELECT : [{ name (null : expression sans alias), star }],
  // null si inconnues.
  function outputs(sel, depth = 0) {
    if (depth > 8) return null;
    const out = [];
    for (const [s, e, alias] of sel.items) {
      if (alias !== null) {
        // Alias lu sur son jeton : "Nom" garde sa casse.
        const a = r.isWord(e, "AS") ? e + 1 : e;
        out.push({ name: isName(r, a) ? nameAt(r, a) : alias, star: false });
        continue;
      }
      if (e - s === 1 && r.isOp(s, "*")) {
        // * : colonnes de chaque relation dans l'ordre ; une colonne de USING n'est rendue qu'une fois.
        const seen = new Set();
        for (const item of sel.from) {
          if (r.isWord(item.start - 1, "NATURAL") || r.isWord(item.start - 2, "NATURAL")) return null;
          const cols = relationColumns(item, depth);
          if (!cols) return null;
          const after = item.alias !== null ? item.alias + 1 : item.after;
          const using = [];
          if (r.isWord(after, "USING") && r.isOp(after + 1, "(")) {
            for (let m = after + 2; m < t.length && !r.isOp(m, ")"); m++) if (isName(r, m)) using.push(nameAt(r, m));
          }
          for (const c of cols) {
            if (using.includes(c) && seen.has(c)) continue;
            seen.add(c);
            out.push({ name: c, star: true });
          }
        }
        continue;
      }
      if (e - s === 3 && isName(r, s) && r.isOp(s + 1, ".") && r.isOp(s + 2, "*")) {
        const q = nameAt(r, s);
        const item = sel.from.find((i) => relName(r, i) === q);
        const cols = item ? relationColumns(item, depth) : null;
        if (!cols) return null;
        for (const c of cols) out.push({ name: c, star: false });
        continue;
      }
      if (e - s === 1 && isName(r, s)) { out.push({ name: nameAt(r, s), star: false }); continue; }
      if (e - s === 3 && isName(r, s) && r.isOp(s + 1, ".") && isName(r, s + 2)) {
        out.push({ name: nameAt(r, s + 2), star: false });
        continue;
      }
      out.push({ name: null, star: false });
    }
    return out;
  }

  return duplicated() ?? setOrder();

  // ── Colonne en double d'une table dérivée ou d'une requête du WITH ────────────
  function duplicated() {
    for (const sel of reading.selects) {
      for (const item of sel.from) {
        let inner = null, what = null;
        if (item.open !== null) {
          inner = bodySelect(item.open + 1);
          what = "la table dérivée";
        } else if (item.table !== null && item.schema === null && cteAt(nameAt(r, item.table), item.table) &&
                   !cteAt(nameAt(r, item.table), item.table).columns.length) {
          inner = bodySelect(cteAt(nameAt(r, item.table), item.table).body + 1);
          what = "la requête du WITH";
        }
        if (!inner) continue;
        const out = outputs(inner);
        if (!out) continue;
        const counts = new Map();
        for (const o of out) if (o.name !== null) counts.set(o.name, [...(counts.get(o.name) ?? []), o]);
        const dups = new Map([...counts].filter(([, list]) => list.length > 1));
        if (!dups.size) continue;
        const q = relName(r, item);
        const found = reference(sel, item, q, dups);
        if (!found) continue;
        const [, c, qualified] = found;
        const list = dups.get(c);
        const shown = q && item.alias !== null ? `${what} ${q}` : what;
        const cited = qualified ? `"${q}"."${c}"` : `"${c}"`;
        if (list.some((o) => o.star)) {
          return `ORA-00904: ${cited}: invalid identifier - ${shown} rend deux colonnes ${c} (son SELECT * ` +
            "réunit les colonnes de chaque table) : Oracle ne sait pas laquelle citer. Nommez-les dans son SELECT, " +
            `avec un alias pour l'une d'elles (a.${c.toLowerCase()}, b.${c.toLowerCase()} ${c.toLowerCase()}2), au lieu de *.`;
        }
        return `ORA-00918: ${c}: column ambiguously specified - appears in  and  - ${shown} rend deux colonnes ` +
          `${c} : donnez un alias différent à chacune dans son SELECT.`;
      }
    }
    return null;
  }

  // Première citation, dans sel, d'une colonne en double de la relation item (nommée q) :
  // [position, nom, qualifiée] ou null.
  function reference(sel, item, q, dups) {
    const aliases = new Set(sel.items.map(([, , a]) => a).filter((a) => a !== null));
    const only = sel.from.length === 1;
    const fromRegion = sel.region("FROM");
    for (let m = sel.k + 1; m < sel.end; m++) {
      if (!isName(r, m)) continue;
      if (fromRegion && m >= fromRegion[0] && m < fromRegion[1] && !sel.ons.some(([a, b]) => m >= a && m < b)) continue;
      if (q !== null && r.isOp(m + 1, ".") && isName(r, m + 2) && !r.isOp(m - 1, ".") && nameAt(r, m) === q) {
        const c = nameAt(r, m + 2);
        if (!dups.has(c) || r.isOp(m + 3, "(")) continue;
        // Le qualificatif désigne cette relation : aucune requête plus intérieure ne redéclare q.
        let owner = reading.selectOf(m);
        while (owner && owner !== sel && !owner.from.some((i) => relName(r, i) === q)) owner = reading.selectOf(owner.k);
        if (owner === sel) return [m, c, true];
        continue;
      }
      // Sans préfixe, Oracle cherche le nom dans les requêtes englobantes (corrélation) : refus
      // seulement au niveau le plus extérieur.
      if (!only || reading.selectOf(sel.k) !== null || reading.selectOf(m) !== sel || r.isOp(m - 1, ".") || r.isOp(m + 1, ".") || r.isOp(m + 1, "(")) continue;
      const c = nameAt(r, m);
      if (!dups.has(c) || (t[m][0] === "id" && /^(AS|ASC|DESC)$/i.test(t[m][1]))) continue;
      // Alias de colonne (déclaré, ou repris par ORDER BY) : pas une citation de la relation.
      if (aliases.has(c) && (sel.items.some(([, e, a]) => a === c && m >= e && m <= e + 1) ||
          (sel.clauses.ORDER !== undefined && m > sel.clauses.ORDER))) continue;
      return [m, c, false];
    }
    return null;
  }

  // ── ORDER BY d'une opération ensembliste ─────────────────────────────────────
  function setOrder() {
    for (const last of reading.selects) {
      const order = last.region("ORDER", 2);
      if (!order) continue;
      // Remonter aux branches précédentes, au même niveau (sans parenthèses).
      let first = last, op = null;
      for (;;) {
        let k = first.k - 1;
        if (k < 0) break;
        if (k > 0 && r.isWord(k, "ALL", "DISTINCT")) k--;
        if (!r.isWord(k, ...SET_OPS)) break;
        const prev = reading.selects.find((s) => s.end === k && reading.blockOf(s.k) === reading.blockOf(first.k));
        if (!prev) { first = null; break; }
        op = t[k][1].toUpperCase();
        first = prev;
      }
      if (!first || first === last || op === null) continue;
      const out = outputs(first);
      const names = out && out.map((o) => o.name);
      for (let [s, e] of r.splitTop(order[0], order[1])) {
        if (r.isWord(e - 1, "FIRST", "LAST") && r.isWord(e - 2, "NULLS")) e -= 2;
        if (r.isWord(e - 1, "ASC", "DESC")) e--;
        // (k) : la colonne k (Oracle l'admet).
        while (r.isOp(s, "(") && r.matchParen(s, e) === e - 1 && e - s > 2) { s++; e--; }
        if (e - s === 1 && t[s][0] === "num") continue;
        const known = names ? names.filter((x) => x !== null).map((x) => x.toLowerCase()).join(", ") : "";
        const hint = `après ${op === "EXCEPT" ? "MINUS" : op}, ORDER BY ne connaît que les colonnes de la première requête` +
          `${known ? ` (${known})` : ""}, par leur nom ou leur numéro (ORDER BY 1)`;
        // NULL, SYSDATE… : des expressions, pas des noms de colonnes.
        if (e - s === 1 && isName(r, s) && !(t[s][0] === "id" && PSEUDO.has(t[s][1].toUpperCase()))) {
          const c = nameAt(r, s);
          if (!names || names.includes(c)) continue;
          return `ORA-00904: "${c}": invalid identifier - ${hint}.`;
        }
        if (e - s === 3 && isName(r, s) && r.isOp(s + 1, ".") && isName(r, s + 2)) {
          return `ORA-00904: "${nameAt(r, s)}"."${nameAt(r, s + 2)}": invalid identifier - ${hint}, sans nom de table.`;
        }
        return `ORA-01785: ORDER BY item must be the number of a SELECT-list expression - ${hint} : ` +
          "donnez un alias à l'expression dans la première requête, puis triez sur cet alias.";
      }
    }
    return null;
  }
}
