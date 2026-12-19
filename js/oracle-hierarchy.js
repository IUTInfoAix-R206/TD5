// oracle-hierarchy.js - requêtes hiérarchiques : START WITH / CONNECT BY → WITH RECURSIVE.

import { SET_OPS, CONSTANTS, HIER_OPS, Checker } from "./oracle-checks.js";
import { SqlReader } from "./query-reading.js";
import { KEYWORDS, unquoteId } from "./sql-tokens.js";

// Un bloc SELECT hiérarchique devient une requête récursive sur les lignes de son FROM (une
// table, ou des tables reliées par JOIN), chacune désignée par les rowid de ses tables :
//   WITH RECURSIVE _hN(_r1…, LEVEL_, _path, _up, <valeurs portées>) AS (
//       SELECT X.rowid…, 1, <segment>, NULL, … FROM <FROM> WHERE <START WITH>
//       UNION ALL
//       SELECT X.rowid…, _p.LEVEL_ + 1, _p._path || '/' || <segment>, _p._path, …
//           FROM <FROM> JOIN _hN _p ON <CONNECT BY : PRIOR e → _p._qK, LEVEL → _p.LEVEL_ + 1>
//           WHERE <valeurs PRIOR absentes du chemin : arrêt sur boucle>
//       ORDER BY _path)                       -- file : parcours en profondeur (Oracle)
//   SELECT <liste> FROM _hN CROSS JOIN <FROM> WHERE X.rowid = _hN._r1 … [AND (<WHERE>)] <suite>
// La requête finale retrouve chaque ligne par ses rowid (CROSS JOIN : dans l'ordre du parcours) :
// colonnes, alias et sous-requêtes corrélées de l'étudiant y gardent leur sens. Le WHERE
// s'applique après la construction de la hiérarchie, comme sous Oracle ; GROUP BY, HAVING,
// ORDER BY et FETCH suivent. Valeurs portées par la récursion : PRIOR e (_qK sur la ligne, _aK
// sur son parent), CONNECT_BY_ROOT e (_rootK), SYS_CONNECT_BY_PATH(e, s) (_sysK) ;
// CONNECT_BY_ISLEAF : aucune ligne de la hiérarchie n'a celle-ci pour parent (_up).
// ORDER SIBLINGS BY : rang de chaque ligne parmi ses frères (_kN), puis chemin des rangs depuis
// la racine (_wN), clé du tri.
// Vue, requête WITH ou table dérivée dans le FROM (sans rowid) : recopiée dans un WITH
// matérialisé _sN_i qui numérote ses lignes ([ora-rid], nom qu'Oracle refuserait sans guillemets, à la place du rowid) et garde le nom ou
// l'alias de la relation ; * et alias.* de la liste doivent alors avoir été développés colonne
// par colonne (expandJoinStars), sinon ils montreraient [ora-rid]. Une vue n'est reconnue que
// par son nom (option views de translateOracle) : sans elle, son nom est lu comme une table.
// Non simulé, laissé tel quel (message « non simulée » d'oracle-run.js) : table d'un autre
// schéma, virgule dans le FROM, sous-requête dans CONNECT BY, CONNECT_BY_ISCYCLE.

class NotSimulated extends Error {}

class Hierarchy extends Checker {
  constructor(sql, views = null) {
    super(sql);
    this.views = views;           // noms des vues (majuscules), ou null
  }

  isHierarchical(sel) {
    return "CONNECT" in sel.clauses && this.isWord(sel.clauses.CONNECT + 1, "BY");
  }

  // Référence de colonne en m, qualifiée ou non (opérande de PRIOR, CONNECT_BY_ROOT) : suivant.
  reference(m, b) {
    const name = (x) => x < b && ["id", "qid"].includes(this.t[x].kind);
    if (!name(m)) throw new NotSimulated();
    if (this.isOp(m + 1, ".") && name(m + 2)) return m + 3;
    const up = this.t[m].upper;
    if (this.t[m].kind === "id" && (KEYWORDS.has(up) || CONSTANTS.has(up) || this.isOp(m + 1, "("))) {
      throw new NotSimulated();
    }
    return m + 1;
  }

  // Relations du FROM, reliées par JOIN (Oracle applique avant CONNECT BY une jointure écrite
  // dans le WHERE) : { name, a, b, copy } ; name les désigne (alias, sinon nom, sinon alias
  // interne d'une table dérivée), [a, b[ est la relation sans son alias, copy dit qu'elle est
  // une vue, une requête WITH ou une table dérivée (recopiée, sans rowid).
  sources(sel, n) {
    const ctes = new Set(this.reading().ctes.map((c) => this.norm(c.name, c.name + 1)));
    return sel.from.map((r, i) => {
      if (r.schema !== null || (i > 0 && !this.isWord(r.start - 1, "JOIN"))) throw new NotSimulated();
      if (r.table === null && !this.isWord(r.open + 1, "SELECT", "WITH")) throw new NotSimulated();
      const bare = r.table === null ? null : unquoteId(this.t[r.table].text).toUpperCase();
      const copy = r.table === null || ctes.has(this.norm(r.table, r.table + 1)) || !!this.views?.has(bare);
      const name = r.alias !== null ? this.t[r.alias].text : r.table !== null ? this.t[r.table].text : `_d${n}_${i + 1}`;
      return { name, a: r.start, b: r.after, copy };
    });
  }

  // Sans opérateur hiérarchique ni LEVEL (FROM, START WITH, argument de SYS_CONNECT_BY_PATH).
  plain(a, b) {
    for (let m = a; m < b; m++) {
      if (this.isWord(m, ...HIER_OPS) || this.isLevel(m)) throw new NotSimulated();
    }
  }

  translateBlock(sel, n) {
    const { k } = sel;
    let { end } = sel;
    const pos = { ...sel.clauses };
    // Dernier membre d'une opération ensembliste : son ORDER BY, FETCH, OFFSET de fin portent
    // sur l'ensemble et restent après la requête traduite.
    const member = k > 0 && (this.isWord(k - 1, ...SET_OPS) || (this.isWord(k - 1, "ALL") && this.isWord(k - 2, "UNION")));
    const outerAt = !member ? Infinity : Math.min(...["ORDER", "FETCH", "OFFSET"]
      .filter((c) => c in pos && !(c === "ORDER" && this.isWord(pos.ORDER + 1, "SIBLINGS"))).map((c) => pos[c]));
    let rest = "";
    if (outerAt < end) {
      rest = this.gap(outerAt - 1, outerAt) + this.src.slice(this.t[outerAt].start, this.t[end - 1].end);
      end = outerAt;
      for (const c of Object.keys(pos)) if (pos[c] >= end) delete pos[c];
    }
    if (!("FROM" in pos) || ("START" in pos && !this.isWord(pos.START + 1, "WITH"))) {
      throw new NotSimulated();
    }
    // Ordre d'Oracle : WHERE, START WITH et CONNECT BY (l'un ou l'autre d'abord), puis le reste ;
    // GROUP BY et HAVING peuvent aussi précéder START WITH et CONNECT BY (hierarchyOrder refuse
    // les autres ordres). Le reste est recopié clause par clause, dans l'ordre du texte.
    const TAIL = ["GROUP", "HAVING", "ORDER", "FETCH", "OFFSET", "LIMIT", "WINDOW"];
    if (pos.WHERE > Math.min(pos.CONNECT, pos.START ?? end)) throw new NotSimulated();
    const sources = this.sources(sel, n);
    const names = sources.map((x) => x.name);
    const copied = sources.some((x) => x.copy);
    // [début, fin[ d'une clause, jusqu'à la clause suivante ou la fin du bloc (sans ce qui en
    // revient à l'opération ensembliste).
    // CONNECT BY répété : Oracle garde le dernier (relevé sous Oracle 23ai) ; les autres ne sont
    // pas appliqués, mais leurs noms sont vérifiés (ORA-00904).
    const connects = sel.connects.filter((p) => p < end);
    const until = (p) => Math.min(end, ...[...Object.values(pos), ...connects].filter((q) => q > p));
    const region = (name, skip) => !(name in pos) ? null : [pos[name] + skip, until(pos[name])];
    const from = region("FROM", 1), start = region("START", 2), where = region("WHERE", 1);
    this.plain(...from);
    // FROM où chaque relation recopiée devient son WITH _sN_i, sous son nom ou son alias.
    let fromText = "", cut = this.t[from[0]].start;
    const copies = [];
    sources.forEach((x, i) => {
      if (!x.copy) return;
      const copy = `_s${n}_${i + 1}`;
      copies.push(`${copy} AS MATERIALIZED (SELECT *, ROW_NUMBER() OVER () AS [ora-rid] FROM ${this.text(x.a, x.b)})`);
      fromText += this.src.slice(cut, this.t[x.a].start) + `${copy} ${x.name}`;
      let at = x.b;
      if (this.isWord(at, "AS")) at++;
      if (at < from[1] && this.t[at].text === x.name) at++;
      cut = this.t[at - 1].end;
    });
    fromText += this.src.slice(cut, this.t[from[1] - 1].end);
    const rid = (i) => `${names[i]}.${sources[i].copy ? "[ora-rid]" : "rowid"}`;
    if (start) this.plain(...start);
    const h = `_h${n}`;
    // Valeurs portées : [clé, texte de l'expression(, séparateur)], numérotées à partir de 1.
    const prior = [], roots = [], paths = [];
    const carry = (list, a, b, more = null) => {
      const key = this.norm(a, b) + (more === null ? "" : `\x1f${more}`);
      const i = list.findIndex(([x]) => x === key);
      return i >= 0 ? i + 1 : list.push([key, this.text(a, b), more]);
    };
    const last = connects.at(-1);
    let [ca, cb] = [last + 2, until(last)];
    const nocycle = this.isWord(ca, "NOCYCLE");
    if (nocycle) ca++;
    const parentRow = (m, b) => {
      if (this.isOp(m, "(") && this.isSubquery(m)) throw new NotSimulated();
      if (this.isWord(m, "PRIOR")) {
        const next = this.reference(m + 1, b);
        return [next, `_p._q${carry(prior, m + 1, next)}`];
      }
      if (this.isLevel(m)) return [m + 1, "(_p.LEVEL_ + 1)"];
      if (this.isWord(m, ...HIER_OPS)) throw new NotSimulated();
      return null;
    };
    let cond = this.replace(ca, cb, parentRow);
    const cycle = prior.length;                    // valeurs de CONNECT BY : celles d'une boucle
    for (const p of connects.slice(0, -1)) {
      const a = p + (this.isWord(p + 2, "NOCYCLE") ? 3 : 2);
      cond = `(${cond}) AND (1 OR (${this.replace(a, until(p), parentRow)}))`;
    }
    const outer = (m, b) => {
      if (this.isWord(m, "PRIOR", "CONNECT_BY_ROOT")) {
        const next = this.reference(m + 1, b);
        return this.isWord(m, "PRIOR")
          ? [next, `${h}._a${carry(prior, m + 1, next)}`]
          : [next, `${h}._root${carry(roots, m + 1, next)}`];
      }
      if (this.isWord(m, "SYS_CONNECT_BY_PATH") && this.isOp(m + 1, "(")) {
        const close = this.matchParen(m + 1, b);
        const args = close === null ? [] : this.splitTop(m + 2, close);
        if (args.length !== 2 || args.some(([x, y]) => x >= y)) throw new NotSimulated();
        this.plain(m + 2, close);
        for (let x = m + 2; x < close; x++) if (this.isWord(x, "SELECT")) throw new NotSimulated();
        return [close + 1, `${h}._sys${carry(paths, ...args[0], this.text(...args[1]))}`];
      }
      if (this.isWord(m, "CONNECT_BY_ISLEAF")) {
        return [m + 1, `(CASE WHEN EXISTS (SELECT 1 FROM ${h} _l${n} WHERE _l${n}._up = ${h}._path) THEN 0 ELSE 1 END)`];
      }
      if (this.isWord(m, ...HIER_OPS)) throw new NotSimulated();
      return this.isLevel(m) ? [m + 1, `${h}.LEVEL_`] : null;
    };
    // * de la liste : les colonnes de la table seule (celles de la hiérarchie sont internes).
    const list = this.replace(k + 1, pos.FROM, (m, b) => {
      // alias.* d'une relation recopiée : il montrerait [ora-rid].
      if (this.isOp(m, "*") && this.isOp(m - 1, ".") && sources.some((x) => x.copy && x.name === this.t[m - 2]?.text)) {
        throw new NotSimulated();
      }
      if (!this.isOp(m, "*") || !(this.isOp(m - 1, ",") || this.isWord(m - 1, "SELECT", "DISTINCT", "UNIQUE", "ALL"))) {
        return outer(m, b);
      }
      if (names.length > 1 || copied) throw new NotSimulated();
      return [m + 1, `${names[0]}.*`];
    });
    const filter = where ? ` AND (${this.replace(...where, outer)})` : "";
    const tailRegions = TAIL.filter((c) => c in pos).sort((a, b) => pos[a] - pos[b])
      .map((c) => [pos[c], region(c, 0)[1]]);
    let tail = "", siblings = null;
    if ("ORDER" in pos && this.isWord(pos.ORDER + 1, "SIBLINGS")) {
      if ("GROUP" in pos || "HAVING" in pos || !this.isWord(pos.ORDER + 2, "BY")) throw new NotSimulated();
      const [oa, ob] = region("ORDER", 3);
      // Position ou alias du SELECT : son expression (la fenêtre de SQLite ne les connaît pas).
      siblings = this.splitTop(oa, ob).map(([x, y]) => {
        const alone = x + 1 === y || this.isWord(x + 1, "ASC", "DESC", "NULLS");
        const item = !alone ? null : this.t[x].kind === "num" ? sel.items[Number(this.t[x].text) - 1]
          : this.t[x].kind === "id" ? sel.items.find(([, , alias]) => alias === this.t[x].upper) : null;
        if (alone && this.t[x].kind === "num" && !item) throw new NotSimulated();
        return item ? `(${this.replace(item[0], item[1], outer)})` +
            (x + 1 < y ? this.gap(x, x + 1) + this.replace(x + 1, y, outer) : "")
          : this.replace(x, y, outer);
      }).join(", ");
      tail = ` ORDER BY _w${n}._op` +
        (ob < end ? ` ${this.replace(ob, end, outer)}` : "");
    } else {
      tail = tailRegions.map(([a, b]) => ` ${this.replace(a, b, outer)}`).join("");
    }
    // Chemin : un segment par ancêtre, rowid (ordre du parcours) puis valeurs lues par PRIOR
    // dans CONNECT BY. Comme Oracle, il y a boucle quand ces valeurs sont celles d'un ancêtre ;
    // sans PRIOR (CONNECT BY LEVEL <= 4), aucune boucle n'est cherchée. Un NUMBER d'Oracle
    // n'a qu'une écriture : un réel entier (1.0, -0.0), gardé par une colonne sans affinité
    // (CREATE TABLE … AS SELECT), est écrit comme l'entier égal, sinon quote() les distingue.
    // CASE imbriqués : ROUND (traduit en ORA_ROUND, qui lève une erreur sur un infini) n'est
    // évalué que sur un réel fini, à l'intérieur des entiers de SQLite (2^63 ≈ 9,22e18).
    const value = (v) => `CASE WHEN typeof(${v}) = 'real' AND ABS(${v}) < 9.2e18 ` +
      `THEN CASE WHEN ${v} = ROUND(${v}) THEN printf('%d', ${v}) ELSE quote(${v}) END ` +
      `ELSE quote(${v}) END`;
    const key = prior.slice(0, cycle).map(([, e]) => `char(31) || ${value(`(${e})`)}`).join(" || ");
    const segment = names.map((x, i) => `printf('%010d', ${rid(i)})`).join(" || ") + (cycle ? ` || ${key}` : "");
    const number = (list, prefix) => list.map((_, i) => `${prefix}${i + 1}`);
    // Boucle sans NOCYCLE : la ligne qui la ferme est gardée (_cy = 1), sans descendants, et
    // la requête lève ORA-01436 comme Oracle ; avec NOCYCLE, elle est écartée.
    const loop = cycle > 0 && !nocycle;
    const looped = `CASE WHEN instr(_p._path || '/', ${key} || '/') = 0 THEN 0 ELSE 1 END`;
    const columns = [...number(names, "_r"), "LEVEL_", "_path", "_up", "_cy", ...number(prior, "_q"),
      ...number(prior, "_a"), ...number(roots, "_root"), ...number(paths, "_sys")];
    const rowids = names.map((x, i) => rid(i));
    const own = prior.map(([, e]) => `(${e})`);
    const base = [...rowids, "1", segment, "NULL", "0", ...own, ...prior.map(() => "NULL"),
      ...roots.map(([, e]) => `(${e})`), ...paths.map(([, e, s]) => `(${s}) || (${e})`)];
    const step = [...rowids, "_p.LEVEL_ + 1", `_p._path || '/' || ${segment}`, "_p._path", loop ? looped : "0", ...own,
      ...number(prior, "_p._q"), ...number(roots, "_p._root"),
      ...paths.map(([, e, s], i) => `_p._sys${i + 1} || (${s}) || (${e})`)];
    const target = names.length === 1 ? fromText : `(${fromText})`;
    // IS : une table absente d'une jointure externe (LEFT, RIGHT, FULL) a un rowid NULL.
    const links = names.map((x, i) => `${rid(i)} IS ${h}._r${i + 1}`).join(" AND ") +
      (loop ? ` AND ${h}._cy = 0 AND ORA_LOOP((SELECT MAX(_cy) FROM ${h}))` : "");
    // Colonnes nommées dans le SELECT de départ : l'ORDER BY de la récursion lit ces noms.
    let ctes = copies.map((c) => `${c}, `).join("") + `${h}(${columns.join(", ")}) AS (SELECT ${base.map((e, i) => `${e} AS ${columns[i]}`).join(", ")} ` +
      `FROM ${fromText}` +
      (start ? ` WHERE ${this.text(...start)}` : "") +
      ` UNION ALL SELECT ${step.join(", ")} FROM ${fromText} JOIN ${h} _p ON ${cond}` +
      (loop ? " WHERE _p._cy = 0" : cycle ? ` WHERE instr(_p._path || '/', ${key} || '/') = 0` : "") +
      " ORDER BY _path)";
    if (siblings !== null) {
      ctes += `, _k${n}(_path, _up, _rk) AS (SELECT ${h}._path, ${h}._up, ROW_NUMBER() OVER ` +
        `(PARTITION BY ${h}._up ORDER BY ${siblings}, ${h}._path) FROM ${h} CROSS JOIN ${target} WHERE ${links})` +
        `, _w${n}(_path, _op) AS (SELECT _path, printf('%06d', _rk) FROM _k${n} WHERE _up IS NULL ` +
        `UNION ALL SELECT _k${n}._path, _w${n}._op || '.' || printf('%06d', _k${n}._rk) ` +
        `FROM _k${n} JOIN _w${n} ON _k${n}._up = _w${n}._path)`;
    }
    const order = siblings === null ? "" : ` JOIN _w${n} ON _w${n}._path = ${h}._path`;
    const final = `SELECT ${list} FROM ${h} CROSS JOIN ${target}${order} WHERE ${links}${filter}${tail}`;
    // WITH doit ouvrir l'instruction : bloc pris dans une opération ensembliste, ou
    // précédé d'un WITH de premier niveau → encapsulé dans une sous-requête.
    const compound = this.isWord(end, ...SET_OPS) || (k > 0 && this.isWord(k - 1, ...SET_OPS)) ||
      (k > 1 && this.isWord(k - 1, "ALL") && this.isWord(k - 2, "UNION"));
    // Requête principale d'un WITH, à tout niveau : son SELECT suit la ) du dernier élément.
    let open = k - 1;
    if (open >= 0 && this.isOp(open, ")")) {
      for (let depth = 0; open >= 0; open--) {
        depth += (this.isOp(open, ")") ? 1 : 0) - (this.isOp(open, "(") ? 1 : 0);
        if (depth === 0) break;
      }
    }
    const afterWith = open > 0 && this.isOp(k - 1, ")") && this.isWord(open - 1, "AS");
    const query = `WITH RECURSIVE ${ctes} ${final}`;
    return (compound || afterWith ? `SELECT * FROM (${query})` : query) + rest;
  }

  rewriteOne(n) {
    const blocks = this.reading().selects.filter((sel) => this.isHierarchical(sel));
    for (const sel of blocks) {
      const { k, end } = sel;
      if (blocks.some((b) => k < b.k && b.k < end)) continue;   // du plus imbriqué vers l'extérieur
      try {
        const text = this.translateBlock(sel, n);
        return this.src.slice(0, this.t[k].start) + text + this.src.slice(this.t[end - 1].end);
      } catch (e) {
        if (!(e instanceof NotSimulated)) throw e;
      }
    }
    return null;
  }
}

// START WITH / CONNECT BY → WITH RECURSIVE. Les formes non prises en charge (voir Hierarchy)
// sont laissées telles quelles.
export function rewriteHierarchical(sql, views = null) {
  for (let n = 1; n < 50; n++) {
    const rewritten = new Hierarchy(sql, views).rewriteOne(n);
    if (rewritten === null) break;
    sql = rewritten;
  }
  return sql;
}

// Reste-t-il une requête hiérarchique non traduite (forme non simulée) dans ce texte traduit ?
export function untranslatedHierarchy(sql) {
  const r = new SqlReader(sql);
  return r.t.some((_, m) => (r.isWord(m, "CONNECT") && r.isWord(m + 1, "BY")) || r.isWord(m, ...HIER_OPS));
}
