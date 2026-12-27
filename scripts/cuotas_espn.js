// Cuotas del mercado antes del partido (DraftKings, vía la API pública de ESPN): 1X2 y
// total de goles (línea, más y menos). La app las usa para que su cálculo de goles
// (ganador, ambos marcan, total, y combinadas / "Crea tu apuesta" de esos mercados)
// replique al de la casa, en vez de partir solo de las estadísticas (desde 27/12/2026).
// Se guardan en m.source.cuotas y quedan fijas desde que empieza el partido.
const { ESPN_LIGA, mismoEquipo } = require('./promiedos_time');

const HORAS = 48; // partidos que empiezan dentro de este plazo

function decimal(am) {
  const n = Number(String(am ?? '').replace(/[^\d+\-.]/g, ''));
  if (!Number.isFinite(n) || n === 0) return null;
  return n > 0 ? 1 + n / 100 : 1 + 100 / Math.abs(n);
}
const cierre = (x) => x?.close?.odds ?? x?.open?.odds;

async function cuotasEspn(byId, getJson) {
  const ahora = Date.now();
  const cache = new Map();
  let puestas = 0;
  const prox = [...byId.values()].filter((m) => {
    if (m.finPartido || m.source?.statusEnum === 2 || !ESPN_LIGA[m.source?.leagueId] || !m.fechaHora) return false;
    const ini = new Date(`${m.fechaHora}:00-03:00`).getTime();
    return Number.isFinite(ini) && ini > ahora && ini - ahora < HORAS * 3600 * 1000;
  });
  for (const m of prox) {
    // ESPN fecha los partidos en UTC: el día puede ser el siguiente al argentino
    const ini = new Date(`${m.fechaHora}:00-03:00`);
    const dia = ini.toISOString().slice(0, 10).replace(/-/g, '');
    const key = `${ESPN_LIGA[m.source.leagueId]}|${dia}`;
    if (!cache.has(key)) cache.set(key, getJson(`https://site.api.espn.com/apis/site/v2/sports/soccer/${ESPN_LIGA[m.source.leagueId]}/scoreboard?dates=${dia}`).catch(() => null));
    const data = await cache.get(key);
    for (const ev of data?.events || []) {
      const comp = ev?.competitions?.[0];
      const cs = comp?.competitors || [];
      const casa = cs.find((c) => c.homeAway === 'home'), fuera = cs.find((c) => c.homeAway === 'away');
      if (!casa || !fuera || !mismoEquipo(m.local, casa.team?.displayName) || !mismoEquipo(m.visitante, fuera.team?.displayName)) continue;
      const o = (comp.odds || [])[0];
      if (!o) break;
      const l = decimal(cierre(o.moneyline?.home)), v = decimal(cierre(o.moneyline?.away));
      const e = decimal(cierre(o.moneyline?.draw)) || decimal(o.drawOdds?.moneyLine);
      if (!l || !v || !e) break;
      const c = { l: +l.toFixed(3), e: +e.toFixed(3), v: +v.toFixed(3), casa: o.provider?.name || 'ESPN', hora: new Date(ahora).toISOString() };
      const lin = Number(String(o.total?.over?.close?.line ?? '').replace(/[^\d.]/g, '')) || Number(o.overUnder);
      const ov = decimal(cierre(o.total?.over)), un = decimal(cierre(o.total?.under));
      if (lin > 0 && ov && un) Object.assign(c, { linea: lin, mas: +ov.toFixed(3), menos: +un.toFixed(3) });
      m.source = Object.assign({}, m.source, { cuotas: c });
      puestas++;
      break;
    }
  }
  if (prox.length) console.log(`Cuotas del mercado: ${puestas} de ${prox.length} partidos de las próximas ${HORAS} h.`);
}

module.exports = { cuotasEspn, decimal };
