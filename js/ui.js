// ui.js - éléments d'interface communs aux TD (app.js) et aux bacs à sable (sandbox.js).

const MAX_DISPLAY_ROWS = 50;

export function el(tag, opts = {}, children = []) {
  const node = document.createElement(tag);
  if (opts.class) node.className = opts.class;
  if (opts.text != null) node.textContent = opts.text;
  if (opts.html != null) node.innerHTML = opts.html;
  if (opts.attrs) for (const [k, v] of Object.entries(opts.attrs)) node.setAttribute(k, v);
  for (const c of children) node.appendChild(c);
  return node;
}

export function debounce(fn, ms) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

// Stockage du navigateur, parfois refusé (navigation privée) : la page marche sans.
export const storage = {
  get(key) { try { return localStorage.getItem(key); } catch { return null; } },
  set(key, value) { try { localStorage.setItem(key, value); } catch { /* ignore */ } },
};

export function button(text, onClick, cls = "", attrs = {}) {
  const b = el("button", { class: ("btn " + cls).trim(), text, attrs: { type: "button", ...attrs } });
  b.addEventListener("click", onClick);
  return b;
}

// ── Taille du texte ─────────────────────────────────────────────────────────

const ZOOMS = [100, 125, 150, 175, 200]; // taille du texte, en %

// A− / A+ : changent la taille de base posée sur <html> (toutes les tailles sont en rem),
// retenue sous `key` dans ce navigateur.
export function zoomButtons(key) {
  let level = Math.max(0, ZOOMS.indexOf(Number(storage.get(key))));
  const smaller = button("A−", () => change(-1), "", { title: "Réduire le texte", "aria-label": "Réduire le texte" });
  const larger = button("A+", () => change(1), "", { title: "Agrandir le texte", "aria-label": "Agrandir le texte" });
  function change(step) {
    level = Math.min(ZOOMS.length - 1, Math.max(0, level + step));
    document.documentElement.style.fontSize = ZOOMS[level] + "%";
    smaller.disabled = level === 0;
    larger.disabled = level === ZOOMS.length - 1;
    if (step) storage.set(key, ZOOMS[level]);
  }
  change(0);
  return el("div", { class: "btn-group" }, [smaller, larger]);
}

// Titre de la barre : « R1.05 - TD6 » devient le badge du module puis le nom.
export function barTitle(label, title) {
  const [module, ...rest] = label.split(" - ");
  return el("h1", {}, [
    el("span", { class: "bar-module", text: module }),
    ...(rest.length ? [el("span", { text: rest.join(" - ") })] : []),
    ...(title ? [el("span", { class: "bar-label", text: title })] : []),
  ]);
}

// ── Éditeur ─────────────────────────────────────────────────────────────────

// Numéros de ligne d'un éditeur : un calque de même typographie que la saisie, dont le texte,
// invisible, répète les mêmes retours à la ligne ; update() après chaque changement du texte.
export function lineNumbers(textarea) {
  const node = el("div", { class: "q-highlight q-gutter", attrs: { "aria-hidden": "true" } });
  const scroll = () => { node.scrollTop = textarea.scrollTop; };
  textarea.addEventListener("scroll", scroll);
  return {
    node,
    update() {
      node.replaceChildren(...textarea.value.split("\n").map((line) => el("div", { text: line })));
      scroll();
    },
  };
}

// ── Exécution de la sélection ───────────────────────────────────────────────

// Partie sélectionnée de la saisie, ou null si rien (ou tout) est sélectionné.
export function selectedPart(textarea) {
  const part = textarea.value.slice(textarea.selectionStart, textarea.selectionEnd).trim();
  return part && part !== textarea.value.trim() ? part : null;
}

// Le bouton annonce ce qu'il va exécuter (la sélection reste active quand l'éditeur perd le focus).
export function bindRunLabel(textarea, button) {
  const update = () => {
    button.textContent = selectedPart(textarea) ? "Exécuter la sélection ▶" : "Exécuter ▶";
  };
  for (const type of ["select", "keyup", "mouseup", "input", "focus"]) textarea.addEventListener(type, update);
  // Un clic dans l'éditeur ne vide la sélection qu'après « mouseup ».
  textarea.addEventListener("click", () => setTimeout(update));
  document.addEventListener("selectionchange", update);
}

// ── Résultats ───────────────────────────────────────────────────────────────

// ── Énoncés ─────────────────────────────────────────────────────────────────
// Un énoncé vient des commentaires d'un corrigé, en Markdown (Pandoc) : texte avec `code`, et
// tableaux « | a | b | » dont la 2e ligne est « |---|---| », éventuellement légendés par un
// paragraphe « : légende » (ou « Table: légende ») juste avant ou juste après.
// statementBlocks est PUR (testé par scripts/test-statement.mjs) :
//   [{ type: "text", text }, { type: "table", caption, header: [...], rows: [[...]] }, …]
const TABLE_SEP = /^\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?$/;
const CAPTION = /^(?::|Table:)\s+(.+)$/;
const cells = (line) => line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());

export function statementBlocks(text) {
  const lines = String(text ?? "").split("\n");
  const blocks = [];
  let buf = [];
  const flush = () => { if (buf.length) blocks.push({ type: "text", lines: buf }); buf = []; };
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t.startsWith("|") && TABLE_SEP.test((lines[i + 1] || "").trim())) {
      flush();
      const table = { type: "table", caption: "", header: cells(t), rows: [] };
      for (i += 2; i < lines.length && lines[i].trim().startsWith("|"); i++) table.rows.push(cells(lines[i]));
      i--;
      blocks.push(table);
    } else buf.push(lines[i]);
  }
  flush();
  // Légende : dernière ligne non vide du texte qui précède, sinon première de celui qui suit.
  blocks.forEach((b, k) => {
    if (b.type !== "table") return;
    for (const [nb, pick] of [[blocks[k - 1], "last"], [blocks[k + 1], "first"]]) {
      if (b.caption || !nb || nb.type !== "text") continue;
      const idx = nb.lines.map((l, j) => j).filter((j) => nb.lines[j].trim());
      const j = pick === "last" ? idx[idx.length - 1] : idx[0];
      const m = j === undefined ? null : CAPTION.exec(nb.lines[j].trim());
      if (m) { b.caption = m[1]; nb.lines.splice(j, 1); }
    }
  });
  // Texte sans lignes vides en bord (l'espacement autour d'un tableau vient du CSS).
  return blocks.map((b) => {
    if (b.type !== "text") return b;
    const ls = [...b.lines];
    while (ls.length && !ls[0].trim()) ls.shift();
    while (ls.length && !ls[ls.length - 1].trim()) ls.pop();
    return { type: "text", text: ls.join("\n") };
  }).filter((b) => b.type !== "text" || b.text);
}

// Texte d'énoncé : les `noms` imposés (notation Markdown des sujets) en police de code.
function inlineCode(parent, text) {
  text.split(/`([^`]+)`/).forEach((part, i) => parent.appendChild(i % 2 ? el("code", { text: part }) : document.createTextNode(part)));
  return parent;
}

export function statementNode(text) {
  const root = el("div", { class: "q-statement" });
  for (const b of statementBlocks(text)) {
    if (b.type === "text") { root.appendChild(inlineCode(el("p"), b.text)); continue; }
    // <figure> + <figcaption> plutôt que <caption> : la légende n'est pas bornée à la largeur
    // (souvent étroite) du tableau.
    const table = el("table", { class: "result-table statement-table" });
    table.appendChild(el("thead", {}, [el("tr", {}, b.header.map((c) => inlineCode(el("th"), c)))]));
    table.appendChild(el("tbody", {}, b.rows.map((r) => el("tr", {}, r.map((c) => inlineCode(el("td"), c))))));
    const figure = el("figure", { class: "statement-figure" });
    if (b.caption) figure.appendChild(inlineCode(el("figcaption"), b.caption));
    figure.appendChild(table);
    root.appendChild(figure);
  }
  return root;
}

export function renderTable(result) {
  if (result.error) {
    return el("div", { class: "sql-error", text: "Erreur SQL : " + result.error });
  }
  const { cols, rows } = result;
  const table = el("table", { class: "result-table" });
  const thead = el("thead");
  thead.appendChild(el("tr", {}, cols.map((c) => el("th", { text: String(c).toUpperCase() }))));
  table.appendChild(thead);

  const tbody = el("tbody");
  const shown = rows.slice(0, MAX_DISPLAY_ROWS);
  for (const row of shown) {
    const tr = el("tr", {}, row.map((cell) => {
      if (cell === null || cell === undefined) {
        return el("td", { class: "cell-null" }, [el("span", { text: "NULL" })]);
      }
      return el("td", { class: typeof cell === "number" ? "cell-num" : "", text: String(cell) });
    }));
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);

  const wrap = el("div", { class: "table-wrap" }, [table]);
  if (rows.length > MAX_DISPLAY_ROWS) {
    wrap.appendChild(el("p", {
      class: "table-more",
      text: `… et ${rows.length - MAX_DISPLAY_ROWS} autres lignes (${rows.length} au total)`,
    }));
  } else if (rows.length === 0) {
    wrap.appendChild(el("p", { class: "table-more", text: "(aucune ligne)" }));
  }
  return wrap;
}

// Résultat de chaque instruction d'un script.
export function renderSteps(steps) {
  const box = el("div", { class: "session-steps" });
  for (const step of steps) {
    const sql = step.sql.replace(/\s+/g, " ").trim();
    const label = sql.length > 90 ? sql.slice(0, 87) + "…" : sql;
    if (step.error !== undefined) {
      box.appendChild(el("div", { class: "sql-error", text: `${label}\n→ ${step.error}` }));
    } else if (step.rows) {
      box.appendChild(el("div", { class: "session-step", text: label }));
      // DESCRIBE : colonne « Null? » vide quand la colonne accepte NULL, comme SQL*Plus.
      const describe = step.cols.join() === "Name,Null?,Type";
      const rows = describe ? step.rows.map(([n, nul, t]) => [n, nul ?? "", t]) : step.rows;
      box.appendChild(renderTable({ cols: step.cols, rows }));
    } else {
      box.appendChild(el("div", { class: "session-step", text: "✓ " + label }));
    }
  }
  return box;
}
