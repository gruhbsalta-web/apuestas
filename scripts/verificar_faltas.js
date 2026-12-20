// Faltas al cierre del partido: el cuadro de estadísticas de Promiedos se atrasa en vivo
// (20/12/2026, Fiorentina-Bologna: 5-3 en Promiedos con 8-6 en otra fuente) y la ficha
// final puede quedar con el dato viejo. Al terminar, se compara con ESPN (que coincidió con
// Promiedos en partidos ya cerrados, ej. Parma-Fiorentina 19-17) durante unas horas:
// - se vuelve a leer la ficha de Promiedos por si se puso al día (las faltas nunca bajan);
// - si coinciden: m.faltasVerificadas = 'espn' y listo;
// - si no: m.faltasRevisar = {promiedos, espn}; la app deja esas apuestas pendientes con
//   el aviso "diferencia entre fuentes" hasta que coincidan o se corrija a mano
//   (data/correcciones.json: "faltas": {"l": N, "v": N}).
const { ESPN_LIGA, mismoEquipo } = require('./promiedos_time');
const { statsFromStatistics } = require('./promiedos_stats');

const VENTANA_H = 8; // horas desde el inicio en que se sigue comparando

async function faltasEspn(getJson, m, cache) {
  const liga = ESPN_LIGA[m.source?.leagueId];
  if (!liga || !m.fechaHora) return null;
  const dia = m.fechaHora.slice(0, 10).replace(/-/g, '');
  const key = `${liga}|${dia}`;
  if (!cache.has(key)) {
    cache.set(key, getJson(`https://site.api.espn.com/apis/site/v2/sports/soccer/${liga}/scoreboard?dates=${dia}`).catch(() => null));
  }
  const data = await cache.get(key);
  for (const ev of data?.events || []) {
    const comp = ev?.competitions?.[0];
    const cs = comp?.competitors || [];
    const casa = cs.find((c) => c.homeAway === 'home'), fuera = cs.find((c) => c.homeAway === 'away');
    if (!casa || !fuera || !mismoEquipo(m.local, casa.team?.displayName) || !mismoEquipo(m.visitante, fuera.team?.displayName)) continue;
    if (!comp?.status?.type?.completed) return null;
    const f = (c) => { const s = (c.statistics || []).find((x) => x.name === 'foulsCommitted'); return s ? Number(s.displayValue) : NaN; };
    const l = f(casa), v = f(fuera);
    return Number.isFinite(l) && Number.isFinite(v) ? { l, v } : null;
  }
  return null;
}

async function verificarFaltas(byId, getJson, SITE, buildId) {
  const ahora = Date.now();
  const cache = new Map();
  const pendientes = [...byId.values()].filter((m) => {
    if (!m.finPartido || !m.stats || m.source?.sinFaltas || m.faltasVerificadas || m.correccion?.faltas) return false;
    const ini = m.fechaHora ? new Date(`${m.fechaHora}:00-03:00`).getTime() : NaN;
    // cada partido se revisa como mucho cada 10 minutos
    if (m.faltasChequeo && ahora - Date.parse(m.faltasChequeo) < 10 * 60 * 1000) return false;
    return Number.isFinite(ini) && ahora - ini < VENTANA_H * 3600 * 1000;
  });
  for (const m of pendientes) {
    m.faltasChequeo = new Date(ahora).toISOString();
    try {
      // Promiedos otra vez: si se puso al día, se toma (nunca baja)
      if (m.source?.gameUrlName) {
        const gameId = m.id.replace(/^promiedos_/, '');
        const data = await getJson(`${SITE}/_next/data/${buildId}/game/${encodeURIComponent(m.source.gameUrlName)}/${gameId}.json`);
        const game = data?.pageProps?.initialData?.game;
        const s = game ? statsFromStatistics(game.statistics, m.stats.goles, game) : null;
        if (s?.faltas) m.stats.faltas = { l: Math.max(s.faltas.l, m.stats.faltas?.l || 0), v: Math.max(s.faltas.v, m.stats.faltas?.v || 0) };
        if (s?.tarjetas) m.stats.tarjetas = { l: Math.max(s.tarjetas.l, m.stats.tarjetas?.l || 0), v: Math.max(s.tarjetas.v, m.stats.tarjetas?.v || 0) };
      }
      const espn = await faltasEspn(getJson, m, cache);
      if (!espn || !m.stats.faltas) continue;
      const p = m.stats.faltas;
      if (p.l === espn.l && p.v === espn.v) {
        m.faltasVerificadas = 'espn';
        delete m.faltasRevisar; delete m.faltasChequeo;
        console.log(`Faltas verificadas con ESPN: ${m.local} - ${m.visitante} ${p.l}-${p.v}`);
      } else {
        m.faltasRevisar = { promiedos: { l: p.l, v: p.v }, espn };
        console.log(`Faltas con diferencia: ${m.local} - ${m.visitante}: Promiedos ${p.l}-${p.v}, ESPN ${espn.l}-${espn.v}`);
      }
    } catch (e) { /* se reintenta en la próxima vuelta */ }
  }
}

module.exports = { verificarFaltas };
