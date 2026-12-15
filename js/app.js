// app.js - interface du TP SQL en ligne.

import { initEngine, runQuery, runSession, getSchema } from "./engine-client.js";
import { gradeSession, lastResult } from "./session-grade.js";
import { makeSheet } from "./sheet.js";
import { hashResult } from "./canon.js";
import { makeStore, buildExport, parseExport, downloadText, exportFilename } from "./store.js";
import { highlightSQL, highlightAlgebra } from "./highlight.js";
import { compileAlgebra, AlgebraError } from "./algebra.js";
import { attachAutocomplete } from "./autocomplete.js";
import { el, debounce, selectedPart, bindRunLabel, renderTable, renderSteps, zoomButtons, barTitle, lineNumbers } from "./ui.js";

let questions = null;
let store = null;
let mode = "sql";       // "sql" | "algebra"
let catalog = null;     // schéma des tables (mode algèbre)
// Option enseignant (masquée aux étudiants) : ?sql dans l'URL affiche, en mode
// algèbre, le SQL compilé depuis la saisie de l'étudiant (jamais la correction).
let showSql = false;
let state = { answers: {}, name: "" };
let sheet = null;       // feuille de réponses (sheet.js)

// ── Utilitaires DOM ─────────────────────────────────────────────────────────

// Affichage uniforme en MAJUSCULES (les valeurs de la base et la complétion le sont déjà).
// upcaseHtml : met le texte visible en capitales sans toucher aux balises ni aux entités.
function upcaseHtml(html) {
  return html.replace(/(<[^>]*>|&[a-zA-Z#0-9]+;)|([^<&]+)/g, (m, tag, txt) => tag || txt.toUpperCase());
}
// upcaseSql : met le DDL en capitales en laissant les lignes de commentaire (--) intactes.
function upcaseSql(text) {
  return text.split("\n").map((l) => (l.trimStart().startsWith("--") ? l : l.toUpperCase())).join("\n");
}

// Énoncé : les `noms` imposés (notation Markdown des sujets) en police de code.
function statementNode(text) {
  const p = el("p", { class: "q-statement" });
  text.split(/`([^`]+)`/).forEach((part, i) => p.appendChild(i % 2 ? el("code", { text: part }) : document.createTextNode(part)));
  return p;
}

// Attend le résultat d'une exécution ; ne le signale que si l'attente se remarque.
async function waiting(resultEl, promise) {
  const slow = setTimeout(() => resultEl.replaceChildren(el("p", { class: "q-partial", text: "Exécution en cours…" })), 300);
  try { return await promise; } finally { clearTimeout(slow); }
}

// ── Rendu de l'en-tête ──────────────────────────────────────────────────────

// Barre du module (titre, progression, feuille de réponses) dans root, présentation du TD dans page.
function renderHeader(root, page) {
  const progress = el("span", { class: "progress", attrs: { id: "progress" }, text: "" });

  const nameInput = el("input", {
    class: "name-input",
    attrs: { type: "text", placeholder: "Votre nom (optionnel)", value: state.name },
  });
  nameInput.addEventListener("input", () => {
    state.name = nameInput.value;
    store.save(state);
  });

  // En mode algèbre, l'export est un fichier texte .algebre (pas .sql).
  const exportExt = mode === "algebra" ? "algebre" : "sql";
  const exportBtn = el("button", { class: "btn", text: "Enregistrer ma feuille",
    attrs: { title: `Télécharger vos réponses dans un fichier .${exportExt}` } });
  exportBtn.addEventListener("click", () => {
    downloadText(exportFilename(questions.tdId, state.name, exportExt), buildExport(questions, state));
  });

  // Reprend une feuille enregistrée (autre poste, autre navigateur) : seules les réponses
  // présentes dans le fichier remplacent celles de la page.
  const fileInput = el("input", { attrs: { type: "file", accept: `.${exportExt},text/plain`, hidden: "" } });
  const importBtn = el("button", { class: "btn", text: "Reprendre une feuille" });
  importBtn.addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", async () => {
    const file = fileInput.files[0];
    fileInput.value = "";
    if (!file) return;
    const saved = parseExport(questions, await file.text());
    if (saved.error) { alert(saved.error); return; }
    const ids = Object.keys(saved.answers);
    if (!ids.length) { alert("Cette feuille ne contient aucune réponse."); return; }
    const replaced = ids.filter((id) => {
      const old = (state.answers[id] || "").trim();
      return old && old.replace(/;$/, "") !== saved.answers[id].replace(/;$/, "");
    });
    if (replaced.length && !confirm(`Remplacer ${replaced.length} réponse(s) de cette page par celles du fichier ?`)) return;
    Object.assign(state.answers, saved.answers);
    if (saved.name) state.name = saved.name;
    store.save(state);
    location.reload();
  });

  const resetBtn = el("button", { class: "btn btn-danger", text: "Tout effacer" });
  resetBtn.addEventListener("click", () => {
    if (!confirm("Effacer toutes vos réponses enregistrées dans ce navigateur ?")) return;
    store.clear();
    try { localStorage.removeItem(`webtd:${questions.tdId}:playground`); } catch { /* ignore */ }
    state = { answers: {}, name: "" };
    location.reload();
  });

  root.appendChild(el("header", { class: "bar" }, [
    barTitle(questions.tdLabel, questions.title),
    el("div", { class: "bar-tools" }, [progress, zoomButtons(`webtd:${questions.tdId}:zoom`), exportBtn, importBtn, fileInput]),
  ]));

  const header = el("div", { class: "td-intro" });
  if (questions.intro) header.appendChild(el("p", { class: "intro", text: questions.intro }));
  if (questions.subjectPdf) {
    header.appendChild(el("p", { class: "subject-pdf" }, [
      el("a", {
        text: "📄 Ouvrir le sujet (PDF)",
        attrs: { href: questions.subjectPdf, target: "_blank", rel: "noopener" },
      }),
    ]));
  }
  header.appendChild(el("div", { class: "header-actions" }, [nameInput, resetBtn]));
  header.appendChild(el("p", {
    class: "hint",
    text: "Vos réponses sont enregistrées automatiquement, dans ce navigateur uniquement : pour changer de poste, enregistrez votre feuille puis reprenez-la. La base est réinitialisée à chaque exécution.",
  }));
  page.appendChild(header);
}

// ── Panneau schéma ──────────────────────────────────────────────────────────

async function renderSchemaPanel(root) {
  const rel = questions.database && questions.database.relationalSchema;
  // Mode algèbre : afficher le schéma relationnel (notation du cours), pas le SQL.
  if (mode === "algebra" && Array.isArray(rel) && rel.length) {
    const details = el("details", { class: "schema-panel", attrs: { open: "" } });
    details.appendChild(el("summary", { text: "Schéma relationnel" }));
    const box = el("div", { class: "schema-rel" });
    for (const line of rel) box.appendChild(el("div", { class: "schema-rel-line", html: upcaseHtml(line) }));
    details.appendChild(box);
    root.appendChild(details);
    return;
  }
  const details = el("details", { class: "schema-panel" });
  details.appendChild(el("summary", { text: "Schéma de la base de données" }));
  const pre = el("pre", { class: "schema-sql", text: "Chargement…" });
  details.appendChild(pre);
  root.appendChild(details);
  try {
    const text = await fetch(questions.database.schemaFile).then((r) => r.text());
    pre.textContent = upcaseSql(text.trim());
  } catch {
    pre.textContent = "(schéma indisponible)";
  }
}

// Rappel de syntaxe (mode algèbre) - panneau repliable pour les étudiants.
function renderSyntaxPanel(root) {
  const details = el("details", { class: "schema-panel syntax-panel" });
  details.appendChild(el("summary", { text: "Rappel : syntaxe de l'algèbre relationnelle" }));
  const body = el("div", { class: "syntax-body" });
  body.innerHTML = `
    <p>Une requête est une <strong>suite d'affectations</strong> (une par ligne, avec <code>:=</code> ou <code>=</code>) ;
       la <strong>dernière relation</strong> définie est la réponse. Exemple :</p>
    <pre>R1 := SELECTION (Avion / capacite &gt; 350)
R2 := PROJECTION (R1 / numAv, nomAv)</pre>
    <table class="syntax-table"><thead><tr><th>Opérateur</th><th>Forme</th></tr></thead><tbody>
      <tr><td>SÉLECTION</td><td>SÉLECTION (R / <em>condition</em>)</td></tr>
      <tr><td>PROJECTION</td><td>PROJECTION (R / attr1, attr2, …)</td></tr>
      <tr><td>RENOMMAGE</td><td>RENOMMAGE (R / ancien -&gt; nouveau, …) (ou →)</td></tr>
      <tr><td>UNION · INTERSECTION · DIFFÉRENCE</td><td>UNION (R1, R2)</td></tr>
      <tr><td>PRODUIT</td><td>PRODUIT (R1, R2)</td></tr>
      <tr><td>JOINTURE</td><td>JOINTURE (R1, R2 / attrG <em>op</em> attrD)</td></tr>
      <tr><td>JOINTURE_NATURELLE</td><td>JOINTURE_NATURELLE (R1, R2)</td></tr>
      <tr><td>DIVISION</td><td>DIVISION (R1, R2)</td></tr>
    </tbody></table>
    <p class="syntax-note">
      Conditions : comparateurs <code>=</code> <code>&lt;&gt;</code> (ou <code>!=</code>, <code>≠</code>) <code>&lt;</code> <code>&gt;</code>
      <code>&lt;=</code> (ou <code>≤</code>) <code>&gt;=</code> (ou <code>≥</code>) ; connecteurs <code>ET</code> / <code>OU</code> / <code>NON</code> ;
      chaînes entre apostrophes <code>'TEXTE'</code> ; heures <code>HH:MM</code> ;
      comparaison entre deux attributs (<code>adresse = villeDep</code>) ;
      une condition peut continuer à la ligne après <code>ET</code> ou <code>OU</code> ;
      commentaire <code>--</code> en fin de ligne ; noms de relations du type
      <code>R1</code>, <code>R2.1</code>, <code>R'4.1</code>, chacun affecté une seule fois. Opérateurs en <strong>MAJUSCULES</strong>, avec ou sans accent
      (<code>SÉLECTION</code> ou <code>SELECTION</code>).
    </p>`;
  details.appendChild(body);
  root.appendChild(details);
}

// Section « Comment fonctionne cette page ? » + terrain d'essai (sans évaluation).
function renderHowItWorks(root) {
  const isAlg = mode === "algebra";
  const what = isAlg ? "votre expression en algèbre relationnelle" : "votre requête SQL";
  const details = el("details", { class: "schema-panel howto-panel" });
  details.appendChild(el("summary", { text: "Comment fonctionne cette page ?" }));
  const body = el("div", { class: "howto-body" });
  const intro = el("div", { class: "howto-text" });
  intro.innerHTML = `
    <p>Pour chaque question, écrivez ${what} puis cliquez <strong>Exécuter</strong>
       (ou <code>Ctrl</code>/<code>Cmd</code> + <code>Entrée</code>).
       ${isAlg ? "Elle est traduite en SQL et exécutée" : "Elle est exécutée"} sur la base,
       et le résultat s'affiche dans une table. Si une partie du texte est sélectionnée, elle
       seule est exécutée, sans être évaluée.</p>
    <p>Un retour automatique compare votre résultat au résultat attendu (nombre de colonnes,
       de lignes et contenu) et affiche <strong>✓ Résultat exact</strong> si tout correspond -
       <em>sans jamais afficher la correction</em>.</p>
    <p>La base est <strong>réinitialisée à chaque exécution</strong> : vous pouvez tout tester
       sans risque. Vos réponses restent dans ce navigateur ; le bouton
       <strong>Enregistrer ma feuille</strong> les télécharge dans un fichier .${isAlg ? "algebre" : "sql"}, et
       <strong>Reprendre une feuille</strong> les recharge, par exemple sur un autre poste.</p>
    ${isAlg ? "<p>La notation de référence est imposée (voir le rappel de syntaxe) ; toute erreur est signalée précisément avec le numéro de ligne.</p>" : ""}
    ${questions.database.oracleFile ? `<p>Les questions qui <strong>modifient le schéma ou les données</strong> (ALTER, CREATE,
       UPDATE…) acceptent plusieurs instructions, comme SQL*Plus. Elles sont notées sur
       <strong>l'état de la base</strong> obtenu, pas sur le texte de la réponse. Chacune part des données
       d'origine, ou de l'état obtenu après vos réponses aux questions indiquées : elle reste
       bloquée tant que celles-ci ne sont pas exactes.</p>` : ""}`;
  body.appendChild(intro);

  // ── Terrain d'essai ────────────────────────────────────────────────────────
  body.appendChild(el("p", { class: "howto-pg-title", text: "Terrain d'essai (sans évaluation)" }));
  body.appendChild(el("p", { class: "howto-pg-sub", text: isAlg
    ? "Testez n'importe quelle expression : le résultat s'affiche, sans jugement de correction."
    : "Testez n'importe quelle requête : le résultat s'affiche, sans jugement de correction." }));

  const pgKey = `webtd:${questions.tdId}:playground`;
  const textarea = el("textarea", { class: "q-input", attrs: { spellcheck: "false", rows: "5",
    placeholder: isAlg ? "Écrivez une expression algébrique à tester…" : "Écrivez une requête SQL à tester…" } });
  try { textarea.value = localStorage.getItem(pgKey) || ""; } catch { /* ignore */ }
  const code = el("code");
  const pre = el("pre", { class: "q-highlight", attrs: { "aria-hidden": "true" } }, [code]);
  const gutter = lineNumbers(textarea);
  const editor = el("div", { class: "q-editor" }, [pre, gutter.node, textarea]);
  const highlight = isAlg ? highlightAlgebra : highlightSQL;
  const sync = () => { code.innerHTML = highlight(textarea.value + "\n"); gutter.update(); pre.scrollTop = textarea.scrollTop; pre.scrollLeft = textarea.scrollLeft; };
  const savePg = debounce(() => { try { localStorage.setItem(pgKey, textarea.value); } catch { /* ignore */ } }, 400);
  const resultEl = el("div", { class: "q-result" });

  let pgRunning = false;
  async function runPg() {
    if (pgRunning) return;
    const input = selectedPart(textarea) || textarea.value.trim();
    if (!input) { resultEl.replaceChildren(); return; }
    let sql = input;
    if (isAlg) {
      try { sql = compileAlgebra(input, catalog).sql; }
      catch (e) { resultEl.replaceChildren(el("div", { class: "sql-error", text: String(e && e.message || e) })); return; }
    }
    pgRunning = true;
    try { resultEl.replaceChildren(renderTable(await waiting(resultEl, runQuery(sql, mode)))); }
    catch (e) { resultEl.replaceChildren(el("div", { class: "sql-error", text: String(e && e.message || e) })); }
    finally { pgRunning = false; }
  }

  textarea.addEventListener("input", () => { sync(); savePg(); });
  textarea.addEventListener("scroll", () => { pre.scrollTop = textarea.scrollTop; pre.scrollLeft = textarea.scrollLeft; });
  textarea.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") { e.preventDefault(); runPg(); }
    else if (e.key === "Tab") {
      e.preventDefault();
      const s = textarea.selectionStart, en = textarea.selectionEnd;
      textarea.value = textarea.value.slice(0, s) + "    " + textarea.value.slice(en);
      textarea.selectionStart = textarea.selectionEnd = s + 4;
      sync(); savePg();
    }
  });
  sync();

  const runBtn = el("button", { class: "btn btn-run", text: "Exécuter ▶" });
  runBtn.addEventListener("click", runPg);
  bindRunLabel(textarea, runBtn);
  body.appendChild(editor);
  body.appendChild(el("div", { class: "q-actions" }, [runBtn, el("span", { class: "run-hint", text: "Ctrl/Cmd + Entrée" })]));
  body.appendChild(resultEl);

  details.appendChild(body);
  root.appendChild(details);
}

// ── Évaluation d'une réponse ────────────────────────────────────────────────

// Permutations des indices 0..n-1 (hors identité), pour reconnaître un résultat juste
// aux colonnes près. Limité à 6 colonnes (720 permutations).
function permutations(n) {
  const out = [];
  const rec = (prefix, rest) => {
    if (!rest.length) { out.push(prefix); return; }
    rest.forEach((x, i) => rec(prefix.concat(x), rest.slice(0, i).concat(rest.slice(i + 1))));
  };
  rec([], [...Array(n).keys()]);
  return out.slice(1);
}

async function columnsPermuted(question, result) {
  const n = result.cols.length;
  if (n < 2 || n > 6) return false;
  for (const perm of permutations(n)) {
    const rows = result.rows.map((r) => perm.map((i) => r[i]));
    if (question.hashesSorted.includes(await hashResult(n, rows, false))) return true;
  }
  return false;
}

async function grade(question, result, input = "") {
  if (result.error) return { kind: "error", message: result.error };
  const ncols = result.cols.length;
  const nrows = result.rows.length;
  const colsOk = ncols === question.expectedCols;
  const rowsOk = nrows === question.expectedRows;

  let sortedHash, orderedHash = null;
  try {
    sortedHash = await hashResult(ncols, result.rows, false);
    if (question.orderSensitive) orderedHash = await hashResult(ncols, result.rows, true);
  } catch (e) {
    return { kind: "hashfail", message: String(e && e.message || e), colsOk, rowsOk, ncols, nrows };
  }
  const sortedMatch = question.hashesSorted.includes(sortedHash);

  let exact = sortedMatch;
  let orderWrong = false;
  if (question.orderSensitive) {
    const orderedMatch = orderedHash === question.hashOrdered;
    exact = sortedMatch && orderedMatch;
    orderWrong = sortedMatch && !orderedMatch;
  }

  let kind;
  let permuted = false, roundHint = false;
  if (exact) kind = "exact";
  else if (orderWrong) kind = "order";
  else kind = "wrong";
  if (kind === "wrong" && colsOk && rowsOk) {
    if (await columnsPermuted(question, result)) {
      permuted = true;
      // En algèbre relationnelle, l'ordre des attributs n'a pas de sens.
      kind = mode === "algebra" && !question.orderSensitive ? "exact" : "columns";
    } else if (mode === "sql" && /\b(ROUND|TRUNC)\s*\(/i.test(input)) {
      roundHint = true;
    }
  }
  return { kind, colsOk, rowsOk, ncols, nrows, permuted, roundHint };
}

function chip(label, ok) {
  return el("span", { class: "chip " + (ok ? "chip-ok" : "chip-ko"), text: `${ok ? "✓" : "✗"} ${label}` });
}

function renderFeedback(question, g) {
  const box = el("div", { class: "feedback" });
  if (g.kind === "error") {
    box.classList.add("feedback-error");
    const msg = g.message ? "✗ Erreur SQL : " + g.message : "✗ Erreur SQL";
    box.appendChild(el("span", { class: "chip chip-ko", text: msg }));
    return box;
  }
  if (g.kind === "hashfail") {
    box.classList.add("feedback-error");
    box.appendChild(el("span", {
      class: "chip chip-ko",
      text: "✗ Vérification impossible (calcul du hash) : " + g.message,
    }));
    return box;
  }
  box.appendChild(chip(`Colonnes (attendu ${question.expectedCols}, obtenu ${g.ncols})`, g.colsOk));
  box.appendChild(chip(`Lignes (attendu ${question.expectedRows}, obtenu ${g.nrows})`, g.rowsOk));

  if (g.kind === "exact") {
    box.appendChild(el("span", { class: "chip chip-ok chip-strong", text: "✓ Résultat exact" }));
    if (g.permuted) {
      box.appendChild(el("span", { class: "chip chip-warn", text: "attributs dans un autre ordre (équivalent en algèbre)" }));
    }
  } else if (g.kind === "columns") {
    box.appendChild(el("span", { class: "chip chip-warn", text: "≈ Contenu correct, mais les colonnes ne sont pas dans l'ordre demandé" }));
  } else if (g.kind === "order") {
    box.appendChild(el("span", { class: "chip chip-warn", text: "≈ Contenu correct, mais l'ordre demandé n'est pas respecté" }));
  } else if (g.colsOk && g.rowsOk) {
    box.appendChild(el("span", { class: "chip chip-ko", text: "✗ Bons nombres de colonnes/lignes, mais le contenu diffère" }));
    if (g.roundHint) {
      box.appendChild(el("span", { class: "chip chip-warn", text: "Le résultat attendu n'est pas arrondi : retirez ROUND / TRUNC si l'énoncé ne le demande pas" }));
    }
  } else {
    box.appendChild(el("span", { class: "chip chip-ko", text: "✗ Résultat incorrect" }));
  }
  return box;
}

// ── Carte de question ───────────────────────────────────────────────────────

function difficultyStars(n) {
  if (n == null) return "";
  return "★".repeat(n) + "☆".repeat(Math.max(0, 5 - n));
}

// Texte d'une liste de questions : « Q11, Q16 et Q19 ».
function questionList(ids) {
  const names = ids.map((id) => id.toUpperCase());
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} et ${names[names.length - 1]}` : names[0];
}

function renderSessionFeedback(question, g) {
  const box = el("div", { class: "feedback" });
  const views = question.session.mode === "views";
  // Résultat de la dernière interrogation, noté comme une question ordinaire.
  if (g.result) box.append(...renderFeedback(question, g.result).childNodes);
  if (!question.session.states.length) return box;
  if (g.state) {
    box.appendChild(el("span", { class: "chip chip-ok" + (g.result ? "" : " chip-strong"),
      text: views ? "✓ Vue(s) conforme(s)" : "✓ État de la base exact" }));
    return box;
  }
  box.appendChild(el("span", { class: "chip chip-ko",
    text: views ? "✗ Les vues ne sont pas celles attendues" : "✗ La base n'est pas dans l'état attendu" }));
  for (const k of g.missing) box.appendChild(el("span", { class: "chip chip-ko", text: `${k} : absente` }));
  for (const k of g.extra) box.appendChild(el("span", { class: "chip chip-ko", text: `${k} : en trop` }));
  for (const k of g.different) {
    box.appendChild(el("span", { class: "chip chip-ko", text: views
      ? `${k} : colonnes ou lignes différentes` : `${k} : colonnes, clés ou lignes différentes` }));
  }
  if (!g.probes) {
    box.appendChild(el("span", { class: "chip chip-warn", text: views
      ? "WITH CHECK OPTION : la vue n'accepte pas exactement les modifications attendues"
      : "Contraintes : elles n'acceptent pas exactement les valeurs attendues" }));
  }
  return box;
}

function renderQuestion(container, question) {
  const card = el("section", { class: "question-card", attrs: { id: question.id } });

  const titleBits = [el("span", { class: "q-num", text: "Q" + question.num })];
  if (question.difficulty != null) {
    titleBits.push(el("span", { class: "q-diff", attrs: { title: `difficulté ${question.difficulty}/5` }, text: difficultyStars(question.difficulty) }));
  }
  const status = el("span", { class: "q-status", text: "" });
  titleBits.push(status);
  card.appendChild(el("div", { class: "q-head" }, titleBits));

  card.appendChild(statementNode(question.statement));
  if (question.expectedLabel) {
    const what = question.session ? "Pour vérifier : " : "Attendu : ";
    card.appendChild(el("p", { class: "q-expected", text: what + question.expectedLabel }));
  }
  let lockEl = null;
  if (question.session) {
    const requires = question.session.requires;
    card.appendChild(el("p", { class: "q-start", text: requires.length
      ? `Part de l'état de la base obtenu après ${requires.length > 1 ? "vos réponses" : "votre réponse"} à ${questionList(requires)}.`
      : "Part des données d'origine." }));
    lockEl = el("p", { class: "q-locked" });
    card.appendChild(lockEl);
  }
  if (question.sameAs) {
    card.appendChild(el("p", { class: "q-sameas", text: "Même résultat que " + question.sameAs.toUpperCase() }));
  }

  // Éditeur : textarea transparent au-dessus d'un calque <pre> colorié.
  const placeholder = mode === "algebra"
    ? "Écrivez votre expression algébrique ici…"
    : "Écrivez votre requête SQL ici…";
  const textarea = el("textarea", {
    class: "q-input",
    attrs: { spellcheck: "false", rows: "4", placeholder },
  });
  textarea.value = state.answers[question.id] || "";
  const highlightCode = el("code");
  const highlightPre = el("pre", { class: "q-highlight", attrs: { "aria-hidden": "true" } }, [highlightCode]);
  const gutter = lineNumbers(textarea);
  const editor = el("div", { class: "q-editor" }, [highlightPre, gutter.node, textarea]);
  const highlight = mode === "algebra" ? highlightAlgebra : highlightSQL;

  function syncHighlight() {
    // Ajoute un espace final pour qu'une ligne vide terminale s'affiche comme dans le textarea.
    highlightCode.innerHTML = highlight(textarea.value + "\n");
    gutter.update();
    highlightPre.scrollTop = textarea.scrollTop;
    highlightPre.scrollLeft = textarea.scrollLeft;
  }

  textarea.addEventListener("input", () => {
    sheet.edit(question.id, textarea.value);
    syncHighlight();
  });
  textarea.addEventListener("scroll", () => {
    highlightPre.scrollTop = textarea.scrollTop;
    highlightPre.scrollLeft = textarea.scrollLeft;
  });

  // Autocomplétion contextuelle : tables/colonnes du schéma + mots-clés (SQL) ou
  // opérateurs/relations/attributs (algèbre). Déclenchée à la frappe et par Ctrl/Cmd+Espace.
  const ac = attachAutocomplete(textarea, {
    getMode: () => mode,
    getSchema,
    onInsert: () => {
      sheet.edit(question.id, textarea.value);
      syncHighlight();
    },
  });

  textarea.addEventListener("keydown", (e) => {
    if (ac.handleKeydown(e)) return; // la popup d'autocomplétion a consommé la touche
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      run();
    } else if (e.key === "Tab") {
      e.preventDefault();
      const s = textarea.selectionStart, en = textarea.selectionEnd;
      textarea.value = textarea.value.slice(0, s) + "    " + textarea.value.slice(en);
      textarea.selectionStart = textarea.selectionEnd = s + 4;
      sheet.edit(question.id, textarea.value);
      syncHighlight();
    }
  });
  syncHighlight();

  const runBtn = el("button", { class: "btn btn-run", text: "Exécuter ▶" });
  const hint = el("span", { class: "run-hint", text: "Ctrl/Cmd + Entrée" });
  const resultEl = el("div", { class: "q-result" });
  const feedbackEl = el("div", { class: "q-feedback" });

  // Encart enseignant « SQL généré » (uniquement si ?sql en mode algèbre).
  let sqlPre = null, sqlBox = null;
  if (showSql) {
    sqlPre = el("pre", { class: "sql-generated-pre" });
    sqlBox = el("details", { class: "sql-generated" }, [el("summary", { text: "SQL généré (enseignant)" }), sqlPre]);
  }

  // Question LDD/LMD : bloquée tant qu'un prérequis n'est pas exact.
  function refreshLock() {
    if (!lockEl) return;
    const left = sheet.missing(question.id);
    runBtn.disabled = left.length > 0;
    lockEl.textContent = left.length ? `🔒 Réussissez d'abord ${questionList(left)}.` : "";
  }

  function setStatus(exact) {
    status.textContent = exact ? "✓ Exacte" : "";
    status.className = "q-status " + (exact ? "ok" : "");
  }

  // « Exécution en cours… » si l'attente se remarque ; retiré dès que le verdict arrive.
  let slow = null;
  function stopWaiting() { clearTimeout(slow); slow = null; }

  // Résultat d'une exécution demandée (cause « exécution »).
  function showRun(v) {
    const d = v.detail;
    if (!d || v.state === "verrouillée") {
      resultEl.replaceChildren();
      feedbackEl.replaceChildren();
    } else if (d.changed) {
      resultEl.replaceChildren();
      feedbackEl.replaceChildren(el("p", { class: "q-partial", text: "La réponse a changé pendant l'exécution : exécutez-la de nouveau." }));
    } else if (d.internalError || d.compileError) {
      resultEl.replaceChildren();
      feedbackEl.replaceChildren(errorFeedback(d.internalError ? "Erreur interne : " + d.internalError : d.compileError));
    } else if (d.steps) {
      resultEl.replaceChildren(renderSteps(d.steps));
      feedbackEl.replaceChildren(renderSessionFeedback(question, d.g));
    } else {
      resultEl.replaceChildren(renderTable(d.result));
      feedbackEl.replaceChildren(renderFeedback(question, d.g));
    }
  }

  // Résultat d'une sélection exécutée seule : ni notée ni enregistrée comme verdict.
  function showSelection(out) {
    if (out.state === "verrouillée") {
      resultEl.replaceChildren();
      feedbackEl.replaceChildren();
      return;
    }
    const o = out.output;
    resultEl.replaceChildren(out.error ? el("div", { class: "sql-error", text: out.error })
      : o.steps ? renderSteps(o.steps) : renderTable(o.result));
    feedbackEl.replaceChildren(el("p", { class: "q-partial",
      text: "Sélection exécutée seule, sans évaluation. Désélectionnez pour évaluer la réponse entière." }));
  }

  sheet.subscribe((id, v, cause) => {
    if (id !== question.id) return;
    setStatus(v.state === "exacte");
    refreshLock();
    if (sqlPre && v.detail) {
      if (v.detail.compileError && mode === "algebra") sqlPre.textContent = "(erreur de compilation)";
      else if (v.detail.sql) sqlPre.textContent = v.detail.sql;
    }
    if (cause === "exécution") { stopWaiting(); showRun(v); }
  });

  let busy = false;
  async function run() {
    if (busy) return;
    busy = true;
    try {
      const part = selectedPart(textarea);
      slow = setTimeout(() => resultEl.replaceChildren(el("p", { class: "q-partial", text: "Exécution en cours…" })), 300);
      const out = await (part ? sheet.runSelection(question.id, part) : sheet.run(question.id));
      stopWaiting();
      if (part && out) showSelection(out);
    } finally { stopWaiting(); busy = false; }
  }

  runBtn.addEventListener("click", run);
  bindRunLabel(textarea, runBtn);

  card.appendChild(editor);
  card.appendChild(el("div", { class: "q-actions" }, [runBtn, hint]));
  card.appendChild(resultEl);
  card.appendChild(feedbackEl);
  if (sqlBox) card.appendChild(sqlBox);
  container.appendChild(card);
}

function errorFeedback(message) {
  return el("div", { class: "feedback feedback-error" }, [el("span", { class: "chip chip-ko", text: "✗ " + message })]);
}

// ── Évaluateur de la page (sheet.js) : exécute dans le Worker, puis note ─────

// Exécute et note une réponse : { state, detail } (voir sheet.js).
async function evaluateAnswer(question, input, prereqs) {
  if (question.session) {
    const run = await runSession(prereqs, input, question.session.probes, question.session.mode);
    if (run.error) return { state: run.interrupted ? "interrompue" : "erreur", detail: { compileError: run.error } };
    const g = await gradeSession(question, run);
    g.state = g.exact;
    if (question.expectedCols !== null) {
      const r = lastResult(run.steps);
      g.result = r
        ? await grade(question, { cols: r.cols, rows: r.rows }, input)
        : { kind: "error", message: "aucune requête d'interrogation : terminez par la requête demandée" };
      g.exact = g.state && g.result.kind === "exact";
    }
    return { state: g.exact ? "exacte" : "inexacte", detail: { steps: run.steps, g } };
  }
  let sql = input;
  if (mode === "algebra") {
    try {
      sql = compileAlgebra(input, catalog).sql;
    } catch (e) {
      return { state: "erreur", detail: { compileError: String(e && e.message || e) } };
    }
  }
  const result = await runQuery(sql, mode);
  const g = await grade(question, result, input);
  const state = result.interrupted ? "interrompue" : g.kind === "exact" ? "exacte" : g.kind === "error" ? "erreur" : "inexacte";
  return { state, detail: { result, g, sql: mode === "algebra" ? sql : null } };
}

// Exécute une partie de la réponse, sans la noter.
async function executePart(question, part, prereqs) {
  if (question.session) {
    const r = await runSession(prereqs, part, [], "result");
    if (r.error) throw new Error(r.error);
    return { steps: r.steps };
  }
  const sql = mode === "algebra" ? compileAlgebra(part, catalog).sql : part;
  return { result: await runQuery(sql, mode) };
}

// Question de cours : énoncé seul, sans éditeur ni auto-évaluation.
function renderTheory(container, question) {
  const card = el("section", { class: "question-card question-theory", attrs: { id: question.id } });
  card.appendChild(el("div", { class: "q-head" }, [el("span", { class: "q-num", text: "Q" + question.num })]));
  card.appendChild(statementNode(question.statement));
  card.appendChild(el("p", { class: "q-theory-note", text: question.theoryNote || "Question de cours - pas d'auto-évaluation." }));
  container.appendChild(card);
}

// ── Progression ─────────────────────────────────────────────────────────────

function updateProgress() {
  const p = document.getElementById("progress");
  const { exact, total } = sheet.progress();
  if (p) p.textContent = `Exactes : ${exact}/${total}`;
}

// ── Amorçage ────────────────────────────────────────────────────────────────

async function main() {
  const root = document.getElementById("app");
  try {
    questions = await fetch("questions.json").then((r) => r.json());
  } catch {
    root.appendChild(el("p", { class: "fatal", text: "Impossible de charger questions.json." }));
    return;
  }
  mode = questions.mode || "sql";
  document.title = [questions.tdLabel, questions.title].filter(Boolean).join(" - ") || document.title;
  catalog = (questions.database && questions.database.catalog) || null;
  showSql = mode === "algebra" && new URLSearchParams(location.search).has("sql");
  store = makeStore(questions.tdId);
  state = store.load();
  const graded = questions.sections.flatMap((s) => s.items)
    .filter((i) => i.type === "question" && !(i.expectedCols === null && !i.session));
  sheet = makeSheet({ questions: graded, answers: state.answers, evaluate: evaluateAnswer,
    execute: executePart, save: () => store.save(state) });

  root.classList.add("td");
  const page = el("div", { class: "td-page" });
  renderHeader(root, page);
  root.appendChild(page);
  await renderSchemaPanel(page);
  if (mode === "algebra") renderSyntaxPanel(page);
  renderHowItWorks(page);

  const main = el("main", { class: "sections" });
  for (const section of questions.sections) {
    if (section.name) main.appendChild(el("h2", { class: "section-title", text: section.name }));
    for (const item of section.items) {
      if (item.type === "instruction") main.appendChild(el("p", { class: "instruction", text: item.text }));
      else if (item.type === "text") main.appendChild(el("p", { class: "free-text", text: item.text }));
      else if (item.type === "question") {
        if (item.expectedCols === null && !item.session) { renderTheory(main, item); }   // question de cours
        else renderQuestion(main, item);
      }
    }
  }
  page.appendChild(main);

  const status = el("p", { class: "engine-status", text: "Chargement de SQLite (WASM)…" });
  page.appendChild(status);
  try {
    await initEngine(questions.database);
    status.remove();
    // Progression : réévalue les réponses enregistrées dans ce navigateur.
    await sheet.reevaluateAll();
  } catch (e) {
    status.className = "engine-status fatal";
    status.textContent = "Échec du chargement de SQLite : " + (e.message || e)
      + " (la page doit être servie en http(s), pas ouverte via file://).";
  }
  // Progression affichée une fois les réponses enregistrées réévaluées, puis à chaque verdict.
  updateProgress();
  sheet.subscribe(updateProgress);
}

main();
