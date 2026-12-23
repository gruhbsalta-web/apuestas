// Arma data/players.json con estadisticas por jugador a partir de las fichas
// de partido de Promiedos (alineaciones + minuto a minuto).
//
// Alcance (pedido 25/10/2026):
// - Liga Profesional: torneo en curso (Clausura 2026, desde julio).
// - Primera Nacional: desde la Fecha 1.
// - Copa Argentina: sin estadisticas de jugadores.
// En cada liga se toman todas las fechas desde el inicio de la etapa en curso
// (la que Promiedos marca como seleccionada) en adelante, asi que si despues
// vienen playoffs/reducido tambien entran.
//
// Cada corrida es incremental: solo baja las fichas de partidos terminados que
// todavia no estan en data/players.json. Ademas guarda los ausentes
// (lesionados/suspendidos) de los partidos de los proximos dias.
//
// Uso: node scripts/fetch_players.js   (PLAYERS_OUTPUT=ruta para escribir en otro lado)

const fs = require('fs');
const path = require('path');
const { playerLinesFromGame, missingFromGame, coachesFromGame, alineacionFromGame, datosProdeFromGame, normName } = require('./players_lib');
const { statsFromStatistics } = require('./promiedos_stats');
const { calibrarApi, fichaHoraArgentina } = require('./promiedos_time');
const { distinguirClubes, collectTeams, saveTeams } = require('./teams_lib');

const SITE = 'https://www.promiedos.com.ar';
const API = 'https://api.promiedos.com.ar';
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'X-VER': '1.11.7.3'
};
const LEAGUES = [
  { id: 'hc', slug: 'liga-profesional', nombre: 'Liga Profesional' },
  { id: 'ebj', slug: 'primera-nacional', nombre: 'Primera Nacional' }
];
const OUTPUT_PATH = process.env.PLAYERS_OUTPUT || path.join(__dirname, '..', 'data', 'players.json');
// Cada partido procesado se guarda tambien en matches.json (formato de la app),
// asi la pestaña Terminados y los promedios por equipo cubren toda la temporada.
const MATCHES_PATH = process.env.MATCHES_OUTPUT || path.join(__dirname, '..', 'data', 'matches.json');

function matchRecord(ficha, league, country, fechaHora, ronda) {
  const scores = Array.isArray(ficha.scores) ? ficha.scores : [0, 0];
  return {
    id: `promiedos_${ficha.id}`,
    local: ficha?.teams?.[0]?.name || 'Desconocido',
    visitante: ficha?.teams?.[1]?.name || 'Desconocido',
    fechaHora,
    finPrimerTiempo: true,
    finPartido: true,
    stats: statsFromStatistics(ficha.statistics, { l: Number(scores[0]) || 0, v: Number(scores[1]) || 0 }, ficha),
    source: {
      provider: 'promiedos',
      leagueId: league.id,
      leagueName: league.nombre,
      country,
      gameUrlName: ficha.url_name,
      statusShort: ficha?.status?.short_name || 'Final',
      ronda: ronda || null,
      // árbitro: para el ajuste de faltas en la app
      arbitro: ((Array.isArray(ficha?.game_info) ? ficha.game_info : []).find((x) => /rbitro/i.test(String(x?.name || ''))) || {}).value || undefined
    }
  };
}
const DELAY_MS = Number(process.env.PROMIEDOS_DELAY_MS || 150);
const DAYS_AHEAD = Number(process.env.PROMIEDOS_DAYS_AHEAD || 2);
// RAPIDO=1: vuelta liviana mientras hay partidos en juego (la pone el bucle)
const RAPIDO = process.env.RAPIDO === '1';
// En juego, o desde 1 h antes del inicio (cuando sale la formación) hasta 2 h 30 después
function enVentana(game, fechaHora) {
  if (game?.status?.enum === 2) return true;
  if (!fechaHora) return false;
  const inicio = new Date(`${fechaHora}:00-03:00`).getTime();
  const ahora = Date.now();
  return ahora >= inicio - 60 * 60 * 1000 && ahora <= inicio + 150 * 60 * 1000;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getText(url, tries = 3) {
  for (let i = 1; ; i++) {
    try {
      const r = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(20000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r.text();
    } catch (err) {
      if (i >= tries) throw new Error(`${url}: ${err.message}`);
      await sleep(1000 * i);
    }
  }
}
const getJson = async (url) => distinguirClubes(JSON.parse(await getText(url)));

// "24-10-2026 19:30" -> "2026-10-24T19:30"
function parseFechaHora(s) {
  const m = String(s || '').match(/^(\d{2})-(\d{2})-(\d{4}) (\d{2}):(\d{2})$/);
  return m ? `${m[3]}-${m[2]}-${m[1]}T${m[4]}:${m[5]}` : null;
}

function todayInArgentina() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Argentina/Buenos_Aires', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date());
}

// Fechas de la etapa en curso en adelante, segun los filtros de la pagina de la liga.
function roundKeysFromLeaguePage(pageJson) {
  const filters = pageJson?.pageProps?.data?.games?.filters || [];
  const rounds = filters.filter((f) => f.key && f.key !== 'latest' && /^\d+_\d+_\d+_-?\d+$/.test(f.key));
  const selected = rounds.find((f) => f.selected) || rounds[rounds.length - 1];
  if (!selected) return [];
  const stagePrefix = selected.key.split('_').slice(0, 3).join('_') + '_';
  const firstIdx = rounds.findIndex((f) => f.key.startsWith(stagePrefix));
  const lista = rounds.slice(firstIdx).map((f) => ({ key: f.key, nombre: f.name, actual: f === selected }));
  return lista;
}

// En las vueltas normales solo pueden aparecer partidos nuevos en la fecha actual y
// sus vecinas; el resto se revisa en un barrido completo una vez por día.
function fechasARevisar(rounds, completo) {
  if (completo) return rounds;
  const i = rounds.findIndex((r) => r.actual);
  if (i === -1) return rounds;
  return rounds.slice(Math.max(0, i - 1), i + 2);
}

// v2: los goles de penal (evento tipo 3) cuentan como gol
// v3: arqueros con goles recibidos, atajadas estimadas y vallas invictas
const DATA_VERSION = 3;
const TEMPORADA_MIN = 2027;

// ¿Ya hay partidos argentinos terminados en este año? (matches.json lo escribe
// fetch_promiedos.js justo antes en la misma vuelta)
function hayTerminadosDelAnio(anio) {
  try {
    const m = JSON.parse(fs.readFileSync(MATCHES_PATH, 'utf8')).matches || [];
    return m.some((x) => x.finPartido && ['hc', 'ebj'].includes(x?.source?.leagueId) && String(x.fechaHora || '').startsWith(String(anio)));
  } catch (e) { return false; }
}

// data/fixture.json: partidos de la Liga Profesional (fecha en curso y la siguiente)
// para el prode. Se suma a lo anterior: un partido que ya salió de la ventana queda.
const FIXTURE_PATH = path.join(__dirname, '..', 'data', 'fixture.json');
function guardarFixture(fixture) {
  if (!fixture.size) return;
  let prev = [];
  try { prev = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8')).partidos || []; } catch (e) { /* nuevo */ }
  const anio = todayInArgentina().slice(0, 4);
  const porId = new Map(prev.filter((p) => String(p.fechaHora || '').startsWith(anio)).map((p) => [p.id, p]));
  // se combina con lo anterior (goleadores/asistentes quedan aunque el partido ya no se vuelva a mirar)
  fixture.forEach((p, id) => porId.set(id, { ...(porId.get(id) || {}), ...p }));
  const partidos = [...porId.values()].sort((a, b) => String(a.fechaHora).localeCompare(String(b.fechaHora)));
  const nuevo = JSON.stringify({ liga: 'hc', partidos });
  let viejo = null;
  try { const v = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8')); viejo = JSON.stringify({ liga: v.liga, partidos: v.partidos }); } catch (e) { /* nuevo */ }
  if (nuevo === viejo) return;
  fs.writeFileSync(FIXTURE_PATH, JSON.stringify({ actualizado: new Date().toISOString(), liga: 'hc', partidos }), 'utf8');
  console.log(`fixture.json: ${partidos.length} partidos de la Liga Profesional.`);
}

function emptyOutput() {
  return { actualizado: null, partidos: {}, jugadores: {}, entrenadores: {}, ausentes: {} };
}

// Efectividad = puntos obtenidos / puntos posibles (3 por partido), se calcula en la app.
function addCoaches(out, league, coaches) {
  if (!out.entrenadores) out.entrenadores = {};
  coaches.forEach((c) => {
    const key = `${c.equipoId}|${normName(c.nombre)}`;
    const e = out.entrenadores[key] || (out.entrenadores[key] = {
      nombre: c.nombre, equipo: c.equipo, equipoId: c.equipoId, liga: league.id, edad: c.edad,
      pj: 0, g: 0, e: 0, p: 0, gf: 0, gc: 0
    });
    e.pj += 1;
    if (c.resultado === 'G') e.g += 1;
    else if (c.resultado === 'E') e.e += 1;
    else e.p += 1;
    e.gf += c.gf;
    e.gc += c.gc;
    e.equipo = c.equipo || e.equipo;
    if (c.edad != null) e.edad = c.edad;
  });
}

function addLines(out, league, lines) {
  lines.forEach((l) => {
    const key = `${l.equipoId}|${normName(l.nombre)}`;
    const p = out.jugadores[key] || (out.jugadores[key] = {
      nombre: l.nombre, equipo: l.equipo, equipoId: l.equipoId, liga: league.id,
      posicion: l.posicion, numero: l.numero, edad: l.edad,
      pj: 0, tit: 0, min: 0, goles: 0, asist: 0, amarillas: 0, rojas: 0, penales: 0
    });
    if (l.gr != null) {
      p.gr = (p.gr || 0) + l.gr;
      p.atajadas = Math.round(((p.atajadas || 0) + l.atajadas) * 10) / 10;
      p.vallas = (p.vallas || 0) + l.valla;
    }
    p.pj += 1;
    if (l.titular) p.tit += 1;
    p.min += l.minutos;
    p.goles += l.goles;
    p.asist += l.asist;
    p.amarillas += l.amarillas;
    p.rojas += l.rojas;
    p.penales = (p.penales || 0) + (l.penales || 0);
    // datos de ficha: nos quedamos con los del ultimo partido
    p.equipo = l.equipo || p.equipo;
    if (l.posicion) p.posicion = l.posicion;
    if (l.numero != null) p.numero = l.numero;
    if (l.edad != null) p.edad = l.edad;
  });
}

// Algunas fichas traen el nombre completo y otras no ("Carlos Mayor" /
// "Carlos Alberto Mayor"). Dentro del mismo equipo, si coinciden nombre y
// apellido y uno contiene al otro, se suman en la entrada con más partidos.
function sameNameVariant(a, b) {
  const ta = normName(a).split(' ');
  const tb = normName(b).split(' ');
  if (ta.join(' ') === tb.join(' ') || ta.length < 2 || tb.length < 2) return false;
  const [corto, largo] = ta.length <= tb.length ? [ta, tb] : [tb, ta];
  return corto[0] === largo[0] && corto[corto.length - 1] === largo[largo.length - 1] && corto.every((t) => largo.includes(t));
}

function mergeVariants(map, sumFields) {
  const keys = Object.keys(map);
  const byTeam = new Map();
  keys.forEach((k) => {
    const t = map[k].equipoId;
    if (!byTeam.has(t)) byTeam.set(t, []);
    byTeam.get(t).push(k);
  });
  let unidos = 0;
  byTeam.forEach((ks) => {
    ks.sort((a, b) => map[b].pj - map[a].pj);
    for (let i = 0; i < ks.length; i++) {
      const base = map[ks[i]];
      if (!base) continue;
      for (let j = i + 1; j < ks.length; j++) {
        const other = map[ks[j]];
        if (!other || !sameNameVariant(base.nombre, other.nombre)) continue;
        sumFields.forEach((f) => { base[f] = (base[f] || 0) + (other[f] || 0); });
        delete map[ks[j]];
        unidos++;
      }
    }
  });
  return unidos;
}

async function run() {
  let out = fs.existsSync(OUTPUT_PATH) ? JSON.parse(fs.readFileSync(OUTPUT_PATH, 'utf8')) : emptyOutput();
  // Si cambió la forma de calcular (ej. sumar los goles de penal), se recalcula toda la temporada
  if (out.version !== DATA_VERSION) {
    console.log(`players.json versión ${out.version || 1} -> ${DATA_VERSION}: se recalcula todo.`);
    out = emptyOutput();
  }
  out.version = DATA_VERSION;
  // Temporada (año calendario, como las ligas argentinas). Cuando aparece el primer
  // partido terminado del año nuevo, lo del año anterior ya quedó guardado en
  // data/archivo/argentina/<año>/ (scripts/archivar.js) y se empieza a contar de cero.
  // TEMPORADA_MIN: la 2027 se abrió a pedido el 23/12/2026, con la 2026 ya archivada.
  const anioActual = Math.max(TEMPORADA_MIN, Number(todayInArgentina().slice(0, 4)));
  if (!out.temporada) out.temporada = anioActual;
  if (out.temporada < anioActual && (out.temporada < TEMPORADA_MIN || hayTerminadosDelAnio(anioActual))) {
    console.log(`Temporada nueva: ${out.temporada} -> ${anioActual}. La anterior queda en el archivo; se empieza de cero.`);
    out = emptyOutput();
    out.version = DATA_VERSION;
    out.temporada = anioActual;
  }
  // Barrido completo de todas las fechas: si nunca se hizo, o si el último no fue hoy
  const barridoCompleto = (!out.barridoCompleto && !Object.keys(out.partidos || {}).length) || (!RAPIDO && out.barridoCompleto !== todayInArgentina()) || process.env.BARRIDO_COMPLETO === '1';
  // buildId: de la página de Promiedos o, si no responde, el último guardado por fetch_promiedos
  let buildId = null;
  try {
    const html = await getText(`${SITE}/league/primera-nacional/ebj`);
    buildId = (html.match(/"buildId":"([^"]+)"/) || [])[1];
  } catch (err) { console.warn('Promiedos no respondió la página inicial:', err.message); }
  if (!buildId) {
    try { buildId = JSON.parse(require('fs').readFileSync(require('path').join(__dirname, '..', 'data', 'buildid.json'), 'utf8')).buildId; } catch (e) { /* sin guardado */ }
  }
  if (!buildId) throw new Error('No se pudo resolver el buildId de Promiedos');

  const today = todayInArgentina();
  const ausentesNuevos = {};
  const alineacionesNuevas = {};
  const fixture = new Map();
  const detallesProde = new Map();
  let convertirApi = null;
  const equipos = {};
  const matchesOut = fs.existsSync(MATCHES_PATH)
    ? JSON.parse(fs.readFileSync(MATCHES_PATH, 'utf8'))
    : { matches: [], bets: [], capitalInicial: 0 };
  const matchById = new Map((matchesOut.matches || []).map((m) => [m.id, m]));
  let partidosHistoricos = 0;
  let procesados = 0;
  let errores = 0;
  let deTemporada = 0; // terminados de esta temporada que había que procesar

  for (const league of LEAGUES) {
    const page = await getJson(`${SITE}/_next/data/${buildId}/league/${league.slug}/${league.id}.json`);
    const todasLasFechas = roundKeysFromLeaguePage(page);
    if (!todasLasFechas.length) {
      // entre temporadas puede no haber fixture cargado
      console.warn(`Sin fechas para ${league.nombre} (¿fixture sin publicar o cambió el formato de Promiedos?)`);
      continue;
    }
    const rounds = fechasARevisar(todasLasFechas, barridoCompleto);
    console.log(`${league.nombre}: ${rounds.length} de ${todasLasFechas.length} fechas (${rounds[0].nombre} .. ${rounds[rounds.length - 1].nombre})${barridoCompleto ? ' [barrido completo]' : ''}`);

    for (const round of rounds) {
      const data = await getJson(`${API}/league/games/${league.id}/${encodeURIComponent(round.key)}`);
      const games = Array.isArray(data?.games) ? data.games : [];
      collectTeams(games, equipos);
      if (!convertirApi && games.length) {
        const cal = await calibrarApi(games[0], getJson, SITE, buildId, league.id);
        if (cal) {
          convertirApi = cal.convertir;
          console.log(`Horarios calibrados: zona ${cal.tz}, ajuste API ${cal.delta} min`);
        }
      }
      await sleep(DELAY_MS);
      // Fixture de la Liga Profesional para la pestaña Pronósticos (fecha en curso y la siguiente)
      if (league.id === 'hc') {
        games.forEach((g) => {
          const fh = convertirApi ? convertirApi(parseFechaHora(g.start_time)) : parseFechaHora(g.start_time);
          fixture.set(`promiedos_${g.id}`, {
            id: `promiedos_${g.id}`,
            ronda: round.nombre,
            fechaHora: fh,
            local: g?.teams?.[0]?.name || '',
            visitante: g?.teams?.[1]?.name || '',
            estado: g?.status?.enum ?? null, // 1 programado, 2 en juego, 3 terminado
            goles: Array.isArray(g.scores) ? g.scores : null
          });
        });
      }

      for (const game of games) {
        // aproximada (API calibrada): solo para decidir si es de los proximos dias
        const fechaHora = convertirApi ? convertirApi(parseFechaHora(game.start_time)) : parseFechaHora(game.start_time);
        const terminado = game?.status?.enum === 3;
        const diffDays = fechaHora
          ? Math.round((new Date(`${fechaHora.slice(0, 10)}T00:00:00Z`) - new Date(`${today}T00:00:00Z`)) / 86400000)
          : null;
        const proximo = !terminado && diffDays != null && diffDays >= 0 && diffDays <= DAYS_AHEAD;
        if (terminado && out.partidos[game.id]) continue;
        if (!terminado && !proximo) continue;
        // partidos de otra temporada (ej. en enero Promiedos todavía muestra las fechas de diciembre)
        if (terminado && fechaHora && Number(fechaHora.slice(0, 4)) !== out.temporada) continue;
        if (terminado) deTemporada++;
        // Vuelta rápida (hay partidos en juego): solo se bajan las fichas de los
        // partidos en juego o por empezar; el resto conserva lo de la vuelta anterior.
        if (RAPIDO && proximo && !enVentana(game, fechaHora)) {
          const clave = `promiedos_${game.id}`;
          if (out.ausentes && out.ausentes[clave]) ausentesNuevos[clave] = out.ausentes[clave];
          if (out.alineaciones && out.alineaciones[clave]) alineacionesNuevas[clave] = out.alineaciones[clave];
          continue;
        }

        const url = `${SITE}/_next/data/${buildId}/game/${encodeURIComponent(game.url_name)}/${game.id}.json`;
        let ficha;
        let fichaHora = null;
        try {
          const fichaJson = await getJson(url);
          ficha = fichaJson?.pageProps?.initialData?.game;
          fichaHora = fichaHoraArgentina(fichaJson);
        } catch (err) {
          console.warn(`No se pudo bajar la ficha ${game.id}: ${err.message}`);
          errores++;
          continue;
        } finally {
          await sleep(DELAY_MS);
        }
        if (!ficha) { errores++; continue; }

        if (proximo) {
          ausentesNuevos[`promiedos_${game.id}`] = missingFromGame(ficha);
          const ali = alineacionFromGame(ficha);
          if (ali) alineacionesNuevas[`promiedos_${game.id}`] = ali;
          // Prode en vivo: goleadores, asistentes, primer gol, primer tiempo y rojas parciales
          if (league.id === 'hc' && game?.status?.enum === 2) {
            const parciales = playerLinesFromGame(ficha);
            detallesProde.set(`promiedos_${game.id}`, {
              goleadores: Object.fromEntries(parciales.filter((l) => l.goles > 0).map((l) => [l.nombre, l.goles])),
              asistentes: Object.fromEntries(parciales.filter((l) => l.asist > 0).map((l) => [l.nombre, l.asist])),
              ...datosProdeFromGame(ficha)
            });
          }
          continue;
        }
        const lines = playerLinesFromGame(ficha);
        if (!lines.length) {
          // sin alineacion cargada todavia: se reintenta en la proxima corrida
          console.warn(`Partido ${game.id} (${game.url_name}) sin alineacion, se reintenta despues`);
          continue;
        }
        addLines(out, league, lines);
        // Prode: quién hizo los goles y quién asistió (puntos extra por acertarlos)
        if (league.id === 'hc') {
          detallesProde.set(`promiedos_${game.id}`, {
            // {jugador: cantidad}: en el prode cada gol/asistencia acertada suma
            goleadores: Object.fromEntries(lines.filter((l) => l.goles > 0).map((l) => [l.nombre, l.goles])),
            asistentes: Object.fromEntries(lines.filter((l) => l.asist > 0).map((l) => [l.nombre, l.asist])),
            ...datosProdeFromGame(ficha)
          });
        }
        addCoaches(out, league, coachesFromGame(ficha));
        const rec = matchRecord(ficha, league, 'Argentina', fichaHora || fechaHora, round.nombre);
        if (!matchById.has(rec.id)) partidosHistoricos++;
        matchById.set(rec.id, rec);
        out.partidos[game.id] = {
          liga: league.id, fecha: round.nombre, fechaHora: fichaHora || fechaHora,
          local: game?.teams?.[0]?.name, visitante: game?.teams?.[1]?.name
        };
        procesados++;
      }
    }
  }

  detallesProde.forEach((d, id) => { if (fixture.has(id)) Object.assign(fixture.get(id), d); else fixture.set(id, { id, ...d }); });
  guardarFixture(fixture);
  const nEquipos = saveTeams(equipos);
  if (nEquipos) console.log(`teams.json actualizado (${nEquipos} equipos).`);

  matchesOut.matches = [...matchById.values()];
  fs.mkdirSync(path.dirname(MATCHES_PATH), { recursive: true });
  fs.writeFileSync(MATCHES_PATH, JSON.stringify(matchesOut, null, 2), 'utf8');
  console.log(`matches.json: ${partidosHistoricos} partidos terminados agregados (total ${matchesOut.matches.length}).`);

  const unidosJ = mergeVariants(out.jugadores, ['pj', 'tit', 'min', 'goles', 'asist', 'amarillas', 'rojas', 'penales', 'gr', 'atajadas', 'vallas']);
  const unidosE = mergeVariants(out.entrenadores || {}, ['pj', 'g', 'e', 'p', 'gf', 'gc']);
  if (unidosJ || unidosE) console.log(`Nombres unificados: ${unidosJ} jugadores, ${unidosE} entrenadores.`);

  // Solo se reescribe el archivo si cambio algo (evita commits vacios cada 30 min)
  const cambioAusentes = JSON.stringify(out.ausentes || {}) !== JSON.stringify(ausentesNuevos)
    || JSON.stringify(out.alineaciones || {}) !== JSON.stringify(alineacionesNuevas);
  out.alineaciones = alineacionesNuevas;
  if (barridoCompleto) out.barridoCompleto = todayInArgentina();
  out.ausentes = ausentesNuevos;
  if (procesados === 0 && !cambioAusentes && !unidosJ && !unidosE && !barridoCompleto && fs.existsSync(OUTPUT_PATH)) {
    console.log('Sin cambios en jugadores/ausentes.');
    return;
  }
  out.actualizado = new Date().toISOString();
  fs.mkdirSync(path.dirname(OUTPUT_PATH), { recursive: true });
  fs.writeFileSync(OUTPUT_PATH, JSON.stringify(out), 'utf8');
  console.log(`Partidos nuevos procesados: ${procesados}. Total: ${Object.keys(out.partidos).length} partidos, ${Object.keys(out.jugadores).length} jugadores, ${Object.keys(out.entrenadores || {}).length} entrenadores. Errores: ${errores}.`);
  if (deTemporada > 0 && procesados === 0 && Object.keys(out.partidos).length === 0) {
    throw new Error('No se proceso ningun partido: revisar si cambio la API de Promiedos');
  }
}

run().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
