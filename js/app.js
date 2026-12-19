// app.js - interface du TP SQL en ligne.

import { initEngine, getSchema, evaluate, execute, tryRun } from "./engine-client.js";
import { makeSheet } from "./sheet.js";
import { natureOf } from "./nature.js";
import { makeStore, buildExport, parseExport, downloadText, exportFilename } from "./store.js";
import { createEditor } from "./editor.js";
import { queryFeedback, sessionFeedback, errorFeedback, renderFeedback, feedbackText, resultText, stepsText } from "./feedback.js";
import { el, debounce, renderTable, renderSteps, zoomButtons, barTitle, statementNode, reloadNotice } from "./ui.js";
import { load } from "./load.js";

let questions = null;
let store = null;
let mode = "sql";       // "sql" | "algebra"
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

// Attend le résultat d'une exécution ; ne le signale que si l'attente se remarque.
async function waiting(resultEl, promise, text = "Exécution en cours…") {
  const slow = setTimeout(() => resultEl.replaceChildren(el("p", { class: "q-partial", text })), 300);
  try { return await promise; } finally { clearTimeout(slow); }
}

// Page prête : base chargée et réponses enregistrées réévaluées (les verrous en dépendent). Une
// exécution demandée avant attend ce moment au lieu d'échouer ; si le chargement échoue, elle le dit.
const LOAD_FAILED = "La base n'a pas pu être chargée : rechargez la page.";
let setReady, setFailed;
const ready = new Promise((resolve, reject) => { setReady = resolve; setFailed = reject; });
ready.catch(() => {}); // l'échec est affiché par main(), puis par chaque exécution demandée
const whenReady = (resultEl) =>
  waiting(resultEl, ready, "Chargement de la base… Votre requête partira dès qu'elle sera prête.");

// Annonces aux lecteurs d'écran (zone invisible) : un résumé, jamais la table entière. Chacune est
// ajoutée puis retirée : deux questions finies ensemble sont lues toutes les deux, et une annonce
// identique à la précédente est relue.
const ANNOUNCED_MS = 10000;
const announcer = el("div", { class: "sr-only", attrs: { role: "status", "aria-atomic": "false" } });
function announce(text) {
  const line = el("p", { text });
  announcer.appendChild(line);
  setTimeout(() => line.remove(), ANNOUNCED_MS);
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
    store.clear(); // réponses et brouillon du terrain d'essai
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
        text: "Ouvrir le sujet (PDF)",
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
    const text = await load(questions.database.schemaFile).then((r) => r.text());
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
    ${questions.sections.some((s) => s.items.some((item) => item.session)) ? `<p>Les questions qui <strong>modifient le schéma ou les données</strong> (ALTER, CREATE,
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

  // Brouillon gardé par store.js (effacé par « Tout effacer », absent de la feuille enregistrée).
  const savePg = debounce((text) => store.saveDraft(text), 400);
  const runBtn = el("button", { class: "btn btn-run", text: "Exécuter ▶" });
  const pg = createEditor({
    mode, text: store.loadDraft(), rows: 5, label: "Terrain d'essai", getSchema, onChange: savePg, onRun: () => runPg(), runButton: runBtn,
    placeholder: isAlg ? "Écrivez une expression algébrique à tester…" : "Écrivez une requête SQL à tester…",
  });
  const resultEl = el("div", { class: "q-result" });
  // Encart enseignant « SQL généré » (?sql en mode algèbre), comme sur une question.
  const sqlPre = showSql ? el("pre", { class: "sql-generated-pre" }) : null;

  // Exécuté dans l'exécutant, sans note, sur une base neuve ; l'algèbre y est compilée
  // (evaluator.tryRun), comme une réponse.
  let pgRunning = false;
  async function runPg() {
    if (pgRunning) return;
    const input = pg.selection() || pg.text().trim();
    // L'encart ne montre que le SQL de l'exécution en cours (rien en cas d'erreur,
    // de chargement ou d'interruption : le résultat le dit).
    if (sqlPre) sqlPre.textContent = "";
    if (!input) { resultEl.replaceChildren(); return; }
    pgRunning = true;
    try {
      try { await whenReady(resultEl); } catch { throw new Error(LOAD_FAILED); }
      const { result, sql } = await waiting(resultEl, tryRun(input));
      resultEl.replaceChildren(renderTable(result));
      if (sqlPre) sqlPre.textContent = sql ?? "";
      announce("Terrain d'essai : " + resultText(result));
    } catch (e) {
      const text = String(e && e.message || e);
      resultEl.replaceChildren(el("div", { class: "sql-error", text }));
      announce("Terrain d'essai : " + text);
    } finally { pgRunning = false; }
  }

  runBtn.addEventListener("click", runPg);
  body.appendChild(pg.node);
  body.appendChild(el("div", { class: "q-actions" }, [runBtn, el("span", { class: "run-hint", text: "Ctrl/Cmd + Entrée" })]));
  body.appendChild(resultEl);
  if (sqlPre) body.appendChild(el("details", { class: "sql-generated" }, [el("summary", { text: "SQL généré (enseignant)" }), sqlPre]));

  details.appendChild(body);
  root.appendChild(details);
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
    const what = natureOf(question) === "session" ? "Pour vérifier : " : "Attendu : ";
    card.appendChild(el("p", { class: "q-expected", text: what + question.expectedLabel }));
  }
  let lockEl = null;
  if (natureOf(question) === "session") {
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

  // Éditeur commun (editor.js) : la réponse va dans la feuille à chaque changement.
  const runBtn = el("button", { class: "btn btn-run", text: "Exécuter ▶" });
  const editor = createEditor({
    mode, text: state.answers[question.id] || "", rows: 4, label: `Réponse à la question ${question.num}`, getSchema, runButton: runBtn,
    placeholder: mode === "algebra" ? "Écrivez votre expression algébrique ici…" : "Écrivez votre requête SQL ici…",
    onChange: (text) => sheet.edit(question.id, text),
    onRun: () => run(),
  });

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

  const sayLocked = () => say(`Réussissez d'abord ${questionList(sheet.missing(question.id))}.`);

  function setStatus(exact) {
    status.textContent = exact ? "✓ Exacte" : "";
    status.className = "q-status " + (exact ? "ok" : "");
  }

  // « Exécution en cours… » si l'attente se remarque ; retiré dès que le verdict arrive.
  let slow = null;
  function stopWaiting() { clearTimeout(slow); slow = null; }

  const say = (text) => announce(`Question ${question.num} : ${text}`);
  function showFeedback(feedback) {
    feedbackEl.replaceChildren(renderFeedback(feedback));
    say(feedbackText(feedback));
  }

  // Résultat d'une exécution demandée (cause « exécution »).
  function showRun(v) {
    const d = v.detail;
    if (!d || v.state === "verrouillée") {
      resultEl.replaceChildren();
      feedbackEl.replaceChildren();
      if (v.state === "verrouillée") sayLocked();
    } else if (d.changed) {
      const text = "La réponse a changé pendant l'exécution : exécutez-la de nouveau.";
      resultEl.replaceChildren();
      feedbackEl.replaceChildren(el("p", { class: "q-partial", text }));
      say(text);
    } else if (d.internalError || d.compileError) {
      resultEl.replaceChildren();
      showFeedback(errorFeedback(d.internalError ? "Erreur interne : " + d.internalError : d.compileError));
    } else if (d.steps) {
      resultEl.replaceChildren(renderSteps(d.steps));
      showFeedback(sessionFeedback(question, d.g));
    } else {
      resultEl.replaceChildren(renderTable(d.result));
      showFeedback(queryFeedback(question, d.g));
    }
  }

  // Défaut de la page elle-même (affichage) : on le dit dans la carte, à la place du résultat
  // et du retour précédents, plutôt que de le perdre ou de laisser un retour périmé.
  function showInternalError(e) {
    console.error(e);
    resultEl.replaceChildren();
    showFeedback(errorFeedback("Erreur interne : " + String(e && e.message || e)));
  }

  // Résultat d'une sélection exécutée seule : ni notée ni enregistrée comme verdict.
  function showSelection(out) {
    if (out.state === "verrouillée") {
      resultEl.replaceChildren();
      feedbackEl.replaceChildren();
      sayLocked();
      return;
    }
    const o = out.output;
    const note = "Sélection exécutée seule, sans évaluation. Désélectionnez pour évaluer la réponse entière.";
    resultEl.replaceChildren(out.error ? el("div", { class: "sql-error", text: out.error })
      : o.steps ? renderSteps(o.steps) : renderTable(o.result));
    feedbackEl.replaceChildren(el("p", { class: "q-partial", text: note }));
    say(`${out.error ? resultText(out) : o.steps ? stepsText(o.steps) : resultText(o.result)} ${note}`);
  }

  sheet.subscribe((id, v, cause) => {
    if (id !== question.id) return;
    setStatus(v.state === "exacte");
    refreshLock();
    if (sqlPre && v.detail) {
      if (v.detail.compileError && mode === "algebra") sqlPre.textContent = "(erreur de compilation)";
      else if (v.detail.sql) sqlPre.textContent = v.detail.sql;
    }
    if (cause === "exécution") {
      stopWaiting();
      try { showRun(v); } catch (e) { showInternalError(e); }
    }
  });

  let busy = false;
  async function run() {
    if (busy) return;
    busy = true;
    try {
      const part = editor.selection();
      try {
        await whenReady(resultEl);
      } catch {
        resultEl.replaceChildren();
        showFeedback(errorFeedback(LOAD_FAILED));
        return;
      }
      slow = setTimeout(() => resultEl.replaceChildren(el("p", { class: "q-partial", text: "Exécution en cours…" })), 300);
      const out = await (part ? sheet.runSelection(question.id, part) : sheet.run(question.id));
      stopWaiting();
      if (part && out) showSelection(out);
    } catch (e) {
      showInternalError(e);
    } finally { stopWaiting(); busy = false; }
  }

  runBtn.addEventListener("click", run);

  card.appendChild(editor.node);
  card.appendChild(el("div", { class: "q-actions" }, [runBtn, hint]));
  card.appendChild(resultEl);
  card.appendChild(feedbackEl);
  if (sqlBox) card.appendChild(sqlBox);
  container.appendChild(card);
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
    questions = await load("questions.json").then((r) => r.json());
  } catch {
    root.replaceChildren(reloadNotice("Les questions ne sont pas arrivées."));
    return;
  }
  mode = questions.mode || "sql";
  document.title = [questions.tdLabel, questions.title].filter(Boolean).join(" - ") || document.title;
  showSql = mode === "algebra" && new URLSearchParams(location.search).has("sql");
  store = makeStore(questions.tdId);
  state = store.load();
  const graded = questions.sections.flatMap((s) => s.items)
    .filter((i) => i.type === "question" && natureOf(i) !== "cours");
  sheet = makeSheet({ questions: graded, answers: state.answers, evaluate,
    execute, save: () => store.save(state) });

  root.classList.add("td");
  root.appendChild(announcer);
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
        if (natureOf(item) === "cours") renderTheory(main, item);
        else renderQuestion(main, item);
      }
    }
  }
  page.appendChild(main);

  let failure = null;
  const status = el("div", { class: "engine-status", text: "Chargement de SQLite (WASM)…" });
  page.appendChild(status);
  try {
    await initEngine({ ...questions.database, mode });
    status.remove();
    // Progression : réévalue les réponses enregistrées dans ce navigateur.
    await sheet.reevaluateAll();
  } catch (e) {
    failure = e;
    status.className = "engine-status fatal";
    status.replaceChildren(reloadNotice(`La base n'a pas pu être chargée : ${e.message || e}.`));
  }
  // Progression affichée une fois les réponses enregistrées réévaluées, puis à chaque verdict.
  updateProgress();
  sheet.subscribe(updateProgress);
  if (failure) setFailed(failure); else setReady();
}

main().catch((e) => { // page en défaut : elle le dit, et rien ne reste en attente
  document.getElementById("app").prepend(reloadNotice("La page n'a pas pu s'afficher en entier."));
  setFailed(e);
  throw e;
});
