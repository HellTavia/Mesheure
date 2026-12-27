// Appel à l'API Gemini avec choix automatique du modèle, bascule en cas de saturation, délai maximum et annulation.

const API = 'https://generativelanguage.googleapis.com/v1beta'
const SYSTEM = 'Tu es un coach pratique qui aide à bien utiliser des tranches d’une heure (créatif, aide à la maison, temps libre, recherche d’idées / travail, sport, cuisine). Réponds en français, de façon concrète et structurée : étapes numérotées, matériel ou logiciels utiles, durée estimée. Reste concis.'
const FALLBACK = ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash']
const TIMEOUT_MS = 40000      // par modèle
const MAX_MODELS = 3          // modèles essayés par question
const LIST_TTL = 24 * 3600e3  // la liste des modèles est rafraîchie une fois par jour
const STICKY_MS = 3600e3      // après une bascule, le modèle de secours reste prioritaire 1 h

class FatalError extends Error {}

// ---------- Liste et classement des modèles ----------
const EXCLUDE = /(embed|aqa|imagen|image|tts|audio|live|computer-use|robotics|learnlm|gemma|veo|thinking-exp)/i

function rank(name) {
  const v = parseFloat((name.match(/gemini-(\d+(?:\.\d+)?)/) || [])[1] || '0')
  const tier = /flash-lite/.test(name) ? 1 : /flash/.test(name) ? 0 : /pro/.test(name) ? 2 : 3
  const unstable = /(preview|exp|latest)/.test(name) ? 1 : 0
  return [unstable, tier, -v, name.length]
}
export function sortModels(names) {
  return [...new Set(names)].filter(n => /^gemini-/.test(n) && !EXCLUDE.test(n)).sort((a, b) => {
    const ra = rank(a), rb = rank(b)
    for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i] - rb[i]
    return a.localeCompare(b)
  })
}

export async function listModels(key) {
  const r = await fetchTimeout(`${API}/models?pageSize=200`, { headers: { 'x-goog-api-key': key } }, 15000)
  const j = await r.json().catch(() => ({}))
  if (r.status === 400 || r.status === 401 || r.status === 403) throw new FatalError('Clé API refusée. Vérifie-la dans Réglages › Conseil IA.')
  if (!r.ok) throw new Error('Liste des modèles indisponible (HTTP ' + r.status + ')')
  const names = (j.models || [])
    .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map(m => String(m.name || '').replace(/^models\//, ''))
  const sorted = sortModels(names)
  if (!sorted.length) throw new Error('Aucun modèle Gemini disponible pour cette clé.')
  return sorted
}

// ia = state.settings.ia (modifié sur place : models, modelsAt, lastOk) ; save() pour l'enregistrer
export async function refreshModels(ia, save, force = false) {
  if (!force && ia.models?.length && Date.now() - (ia.modelsAt || 0) < LIST_TTL) return ia.models
  ia.models = await listModels(ia.key.trim())
  ia.modelsAt = Date.now()
  save()
  return ia.models
}

function candidates(ia) {
  if (ia.model && ia.model !== 'auto') return [ia.model]
  const list = ia.models?.length ? ia.models : FALLBACK
  const sticky = ia.lastOk && list.includes(ia.lastOk) && Date.now() - (ia.lastOkAt || 0) < STICKY_MS
  const order = sticky ? [ia.lastOk, ...list.filter(m => m !== ia.lastOk)] : list
  return order.slice(0, MAX_MODELS)
}

// ---------- Appel ----------
function fetchTimeout(url, opts, ms, outer) {
  const ctl = new AbortController()
  const t = setTimeout(() => ctl.abort('timeout'), ms)
  const onOuter = () => ctl.abort('cancel')
  outer?.addEventListener('abort', onOuter)
  return fetch(url, { ...opts, signal: ctl.signal })
    .catch(e => { throw ctl.signal.reason === 'cancel' ? new FatalError('Demande annulée.') : ctl.signal.reason === 'timeout' ? new Error('délai dépassé') : new Error('réseau') })
    .finally(() => { clearTimeout(t); outer?.removeEventListener('abort', onOuter) })
}

function thinking(model) {
  if (/^gemini-2\.5-flash/.test(model)) return { thinkingBudget: 0 }
  if (/^gemini-([3-9])/.test(model)) return { thinkingLevel: 'low' }
  return null
}

async function callModel(key, model, question, signal, withThinking = true) {
  const body = { systemInstruction: { parts: [{ text: SYSTEM }] }, contents: [{ role: 'user', parts: [{ text: question }] }] }
  const th = withThinking && thinking(model)
  if (th) body.generationConfig = { thinkingConfig: th }
  const r = await fetchTimeout(`${API}/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key }, body: JSON.stringify(body)
  }, TIMEOUT_MS, signal)
  const j = await r.json().catch(() => ({}))
  const msg = (j.error && j.error.message) || ''
  if (r.status === 400 && th && /think/i.test(msg)) return callModel(key, model, question, signal, false) // réglage non pris en charge
  if (r.status === 401 || r.status === 403 || (r.status === 400 && /api key/i.test(msg))) throw new FatalError('Clé API refusée. Vérifie-la dans Réglages › Conseil IA.')
  if (!r.ok) throw new Error(r.status === 429 ? 'quota ou saturation' : r.status >= 500 ? 'modèle saturé' : r.status === 404 ? 'modèle inconnu' : 'HTTP ' + r.status)
  const txt = ((j.candidates?.[0]?.content?.parts) || []).map(p => p.text || '').join('').trim()
  if (!txt) throw new Error('réponse vide')
  return txt
}

/**
 * Pose la question en essayant plusieurs modèles si besoin.
 * onStatus(texte) informe l'interface ; signal permet d'annuler.
 * Renvoie { text, model }.
 */
export async function askGemini(ia, save, question, { signal, onStatus } = {}) {
  const key = (ia.key || '').trim()
  if (!key) throw new FatalError('Ajoute ta clé API Gemini dans Réglages › Conseil IA.')
  if (ia.model === 'auto' || !ia.model) {
    onStatus?.('Choix du modèle…')
    try { await refreshModels(ia, save) } catch (e) { if (e instanceof FatalError) throw e }
  }
  const errors = []
  for (const model of candidates(ia)) {
    if (signal?.aborted) throw new FatalError('Demande annulée.')
    onStatus?.(`${model} réfléchit…`)
    try {
      const text = await callModel(key, model, question, signal)
      ia.lastOk = model; ia.lastOkAt = Date.now(); save()
      return { text, model }
    } catch (e) {
      if (e instanceof FatalError) throw e
      errors.push(`${model} : ${e.message}`)
      if (e.message === 'modèle inconnu' && ia.models?.length) { ia.modelsAt = 0; save() } // liste à rafraîchir
    }
  }
  if (errors.some(e => /réseau/.test(e)) && errors.every(e => /réseau/.test(e))) throw new Error('Impossible de joindre Gemini. Vérifie ta connexion internet.')
  throw new Error('Gemini est saturé ou indisponible pour le moment. Réessaie dans quelques minutes.\n' + errors.join('\n'))
}

// ---------- Rendu Markdown minimal ----------
export function esc(s) { return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])) }

export function md(s) {
  const inline = t => esc(t).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>').replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
  let html = '', list = null
  const close = () => { if (list) { html += `</${list}>`; list = null } }
  for (const raw of s.split('\n')) {
    const l = raw.trimEnd(); let m
    if ((m = l.match(/^#{1,2}\s+(.*)/))) { close(); html += `<h3>${inline(m[1])}</h3>` }
    else if ((m = l.match(/^#{3,6}\s+(.*)/))) { close(); html += `<h4>${inline(m[1])}</h4>` }
    else if ((m = l.match(/^\s*[-*•]\s+(.*)/))) { if (list !== 'ul') { close(); html += '<ul>'; list = 'ul' } html += `<li>${inline(m[1])}</li>` }
    else if ((m = l.match(/^\s*\d+[.)]\s+(.*)/))) { if (list !== 'ol') { close(); html += '<ol>'; list = 'ol' } html += `<li>${inline(m[1])}</li>` }
    else if (!l.trim()) close()
    else { close(); html += `<p>${inline(l)}</p>` }
  }
  close(); return html
}
