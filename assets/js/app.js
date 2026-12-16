/**
 * Vérificateur d'accessibilité PDF — Neodyr.
 *
 * 100 % côté client : le fichier n'est jamais envoyé. Utilise pdf.js (vendorisé)
 * pour analyser les points d'accessibilité automatiquement vérifiables (RGAA 13.3 / PDF-UA).
 */
import * as pdfjsLib from '../vendor/pdf.min.mjs';

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('../vendor/pdf.worker.min.mjs', import.meta.url).href;

const input = document.getElementById('pdf-input');
const dropzone = document.getElementById('dropzone');
const statusEl = document.getElementById('status');
const errorEl = document.getElementById('error');
const announceEl = document.getElementById('a11y-announce');
const resultsEl = document.getElementById('results');
const resultsTitle = document.getElementById('results-title');
const summaryEl = document.getElementById('results-summary');
const listEl = document.getElementById('results-list');

/* ---------- Interactions (fichier + glisser-déposer) ---------- */
input.addEventListener('change', () => {
  if (input.files && input.files[0]) handleFile(input.files[0]);
});

['dragenter', 'dragover'].forEach((evt) =>
  dropzone.addEventListener(evt, (e) => { e.preventDefault(); dropzone.classList.add('is-dragover'); })
);
['dragleave', 'drop'].forEach((evt) =>
  dropzone.addEventListener(evt, (e) => { e.preventDefault(); dropzone.classList.remove('is-dragover'); })
);
dropzone.addEventListener('drop', (e) => {
  const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (file) handleFile(file);
});

/* ---------- Traitement ---------- */
let busy = false;

document.getElementById('print').addEventListener('click', () => window.print());
document.getElementById('reset').addEventListener('click', () => {
  resultsEl.hidden = true;
  summaryEl.textContent = '';
  listEl.replaceChildren();
  announceEl.textContent = '';
  input.focus();
});

async function handleFile(file) {
  if (busy) return;
  input.value = '';
  resultsEl.hidden = true;
  errorEl.textContent = '';
  announceEl.textContent = '';

  if (file.type !== 'application/pdf' && !/\.pdf$/i.test(file.name)) {
    setError('Ce fichier n’est pas un PDF. Choisissez un document au format PDF.');
    return;
  }

  busy = input.disabled = true;
  statusEl.textContent = 'Analyse du document en cours…';
  try {
    const buffer = await file.arrayBuffer();
    const checks = await analyze(new Uint8Array(buffer));
    render(file.name, checks);
    statusEl.textContent = '';
  } catch (err) {
    if (err && err.name === 'PasswordException') {
      setError('Ce PDF est protégé par un mot de passe : impossible de l’analyser.');
    } else {
      setError('Impossible de lire ce PDF. Le fichier est peut-être endommagé.');
    }
  } finally {
    busy = input.disabled = false;
  }
}

function setError(message) {
  statusEl.textContent = '';
  errorEl.textContent = message; // zone role=alert : annonce assertive + message visible
}

/* ---------- Analyse ---------- */
async function analyze(data) {
  const task = pdfjsLib.getDocument({ data });
  try {
    return await inspect(await task.promise);
  } finally {
    await task.destroy();
  }
}

function metadataText(value) {
  return (Array.isArray(value) ? value : [value])
    .filter(item => typeof item === 'string').join(', ').trim();
}

async function inspect(pdf) {
  const checks = [];
  const { info, metadata } = await pdf.getMetadata().catch(() => ({ info: {}, metadata: null }));
  const meta = info || {};

  // 1. Titre du document
  const title = metadataText(meta.Title) || metadataText(metadata?.get('dc:title'));
  checks.push(check('Titre du document', title ? 'ok' : 'fail',
    title ? `Titre défini : « ${title} ».` : 'Aucun titre défini. Le titre aide à identifier le document (barre de titre, lecteur d’écran).'));

  // 2. Langue du document
  let lang = (meta.Language || '').trim();
  if (!lang && metadata && typeof metadata.get === 'function') {
    lang = metadataText(metadata.get('dc:language'));
  }
  checks.push(check('Langue du document', lang ? 'ok' : 'warn',
    lang ? `Langue déclarée : « ${lang} ».` : 'Langue non détectée automatiquement. Elle doit être définie pour la restitution vocale — à vérifier.'));

  // 3. Balisage (structure logique)
  const markInfo = await pdf.getMarkInfo().catch(() => null);
  const tagged = !!(markInfo && markInfo.Marked === true);
  checks.push(check('Balisage (structure logique)', tagged ? 'ok' : 'fail',
    tagged ? 'Le PDF déclare un balisage. Vérifiez la hiérarchie des titres et l’ordre de lecture.'
      : 'Aucun balisage déclaré. Activez l’export PDF balisé dans le logiciel source, puis contrôlez la structure.'));

  // 4. Texte réel vs document scanné
  const pageCount = pdf.numPages;
  const sample = Math.min(pageCount, 5);
  const emptyPages = [];
  const unreadable = [];
  for (let i = 1; i <= sample; i++) {
    const page = await pdf.getPage(i);
    const text = await page.getTextContent().catch(() => null);
    if (!text) unreadable.push(i);
    else if (!text.items.some(item => item.str?.trim())) emptyPages.push(i);
  }
  const findings = [];
  if (emptyPages.length) {
    findings.push(`Pages sans texte extractible — ${emptyPages.join(', ')}. Vérifiez si ces pages sont vierges ou nécessitent une reconnaissance de caractères.`);
  }
  if (unreadable.length) findings.push(`Extraction impossible sur les pages suivantes — ${unreadable.join(', ')}.`);
  checks.push(check('Texte extractible', findings.length ? 'warn' : 'ok',
    findings.join(' ') || 'Du texte a été extrait sur chaque page examinée. Vérifiez son ordre et sa lisibilité.'));

  // 5. Alternatives des images (si balisé)
  if (tagged) {
    let figures = 0, missingAlt = 0;
    for (let i = 1; i <= sample; i++) {
      const page = await pdf.getPage(i);
      const tree = await page.getStructTree().catch(() => null);
      walkTree(tree, (node) => {
        if (node.role === 'Figure') {
          figures++;
          if (!node.alt || !String(node.alt).trim()) missingAlt++;
        }
      });
    }
    if (figures === 0) {
      checks.push(check('Alternatives des images', 'warn',
        'Aucune figure balisée détectée sur les pages examinées. Vérifiez si des images informatives ont été oubliées.'));
    } else {
      checks.push(check('Alternatives des images', missingAlt > 0 ? 'fail' : 'ok',
        missingAlt > 0 ? `Figures sans alternative textuelle sur les pages examinées — ${missingAlt} sur ${figures}.`
          : `Toutes les figures détectées ont une alternative textuelle. Vérifiez sa pertinence.`));
    }
  } else {
    checks.push(check('Alternatives des images', 'warn',
      'Non vérifiable : le PDF n’étant pas balisé, les alternatives d’images ne peuvent pas être contrôlées.'));
  }

  // 6. Signets / sommaire
  const outline = await pdf.getOutline().catch(() => null);
  const hasOutline = Array.isArray(outline) && outline.length > 0;
  checks.push(check('Signets (navigation)', hasOutline ? 'ok' : 'warn',
    hasOutline ? 'Le document propose des signets pour naviguer entre les sections.'
      : 'Aucun signet. Recommandé pour naviguer, surtout dans les documents longs.'));

  // 7. Formulaire
  if (meta.IsAcroFormPresent) {
    checks.push(check('Champs de formulaire', 'warn',
      'Le document contient un formulaire. Vérifiez manuellement que chaque champ possède une étiquette (infobulle) explicite.'));
  }

  return { checks, pageCount, sample };
}

function walkTree(node, fn) {
  if (!node) return;
  fn(node);
  if (Array.isArray(node.children)) node.children.forEach((c) => walkTree(c, fn));
}

function check(label, status, detail) {
  return { label, status, detail };
}

/* ---------- Rendu ---------- */
function render(fileName, { checks, pageCount, sample }) {
  const fails = checks.filter((c) => c.status === 'fail').length;
  const warns = checks.filter((c) => c.status === 'warn').length;

  const summary = `${fails} à corriger · ${warns} à vérifier · ${checks.length - fails - warns} sans alerte`;
  const scope = pageCount > sample
    ? `Contrôle du contenu limité aux ${sample} premières pages.`
    : 'Échantillon couvrant toutes les pages.';
  summaryEl.textContent = `${fileName} · ${pageCount} page${pageCount > 1 ? 's' : ''}\n${scope}`;
  const counts = [fails, warns, checks.length - fails - warns];
  document.querySelectorAll('#totals strong').forEach((el, i) => {
    el.textContent = counts[i];
  });

  listEl.replaceChildren();
  const badges = { ok: 'Sans alerte', fail: 'À corriger', warn: 'À vérifier' };
  const priority = { fail: 0, warn: 1, ok: 2 };
  checks.sort((a, b) => priority[a.status] - priority[b.status]);
  for (const c of checks) {
    const li = document.createElement('li');
    li.className = 'check ' + c.status;
    const badge = document.createElement('span');
    badge.className = 'check-badge';
    badge.textContent = badges[c.status];
    const body = document.createElement('div');
    const h = document.createElement('h3');
    h.className = 'check-label';
    h.textContent = c.label;
    const d = document.createElement('p');
    d.className = 'check-detail';
    d.textContent = c.detail;
    body.appendChild(h);
    body.appendChild(d);
    li.appendChild(badge);
    li.appendChild(body);
    listEl.appendChild(li);
  }

  resultsEl.hidden = false;
  resultsTitle.focus({ preventScroll: true });
  resultsEl.scrollIntoView();
  // Annonce le bilan aux technologies d'assistance (le focus seul ne lit que le titre).
  announceEl.textContent = `Analyse terminée. ${summary}`;
}
