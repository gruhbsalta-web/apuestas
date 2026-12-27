let fetchImpl = globalThis.fetch;
if (!fetchImpl) {
  try {
    fetchImpl = require('node-fetch');
  } catch (error) {
    fetchImpl = null;
  }
}
const fs = require('fs');
const path = require('path');

const SITE = 'https://www.promiedos.com.ar';
const API = 'https://api.promiedos.com.ar';
const ANCHOR_LEAGUE_PATH = '/league/primera-nacional/ebj';
const DELAY_MS = Number(process.env.PROMIEDOS_DELAY_MS || 150);
const OUTPUT_PATH = path.join(__dirname, '..', 'data', 'matches.json');
const LEAGUE_OVERRIDE = (process.env.PROMIEDOS_LEAGUES || '').split(',').map((v) => v.trim()).filter(Boolean);
// Paises/categorias del menu de Promiedos que queremos cubrir. El resto
// (Alemania, Portugal, Francia, Brasil, Uruguay, Paraguay, Colombia, Chile,
// Mexico, EEUU, Selecciones) queda afuera a proposito.
const COUNTRY_WHITELIST = ['Argentina', 'Inglaterra', 'España', 'Italia', 'Internacional'];
// Ligas que se siguen, agrupadas por pais. Para sumar otra liga o pais basta
// con agregar su id de Promiedos aca (y el pais en COUNTRY_BY_LEAGUE).
// Argentina: Liga Profesional, Primera Nacional, Copa Argentina y Trofeo de Campeones.
// Europa (solo partidos, sin planteles): Premier League, La Liga y Serie A.
// Internacional: Champions League y Copa Sudamericana.
const LEAGUE_ID_INCLUDE = new Set(['hc', 'ebj', 'gea', 'h', 'bb', 'bh', 'fhc', 'dij', 'hcif', 'cd']);
const COUNTRY_BY_LEAGUE = {
  hc: 'Argentina', ebj: 'Argentina', gea: 'Argentina', hcif: 'Argentina',
  h: 'Inglaterra', bb: 'España', bh: 'Italia', cd: 'Italia',
  fhc: 'Internacional', dij: 'Internacional'
};
// Si una liga no aparece en el menú de Promiedos (pasa con algunas copas), se agrega igual
// con su dirección conocida.
const LIGA_FIJA = {
  dij: { url_name: 'conmebol-sudamericana', name: 'Copa Sudamericana' },
  hcif: { url_name: 'trofeo-de-campeones', name: 'Trofeo de Campeones' }, // final única de fin de año (desde 19/12/2026)
  cd: { url_name: 'supercoppa-italiana', name: 'Supercopa de Italia' } // diciembre (desde 21/12/2026)
};
// Ligas puntuales que no queremos aunque su pais/categoria este en la
// whitelist: reserva/amateur argentino (no estan en las listas de equipos
// de la app) y las copas domesticas de Inglaterra/España/Italia (de las
// ligas extranjeras solo interesa la liga top y las copas internacionales,
// no las copas locales tipo FA Cup/Copa del Rey/Coppa Italia).
const LEAGUE_ID_EXCLUDE = new Set([
  'iage', // Promocional Amateur (AR)
  'hhbc', // Liga Profesional - Reserva (AR)
  'hgee', // Copa de la Liga - Reserva (AR)
  'j', // Carabao Cup (ING)
  'i', // FA Cup (ING)
  'bd', // Copa del Rey (ESP)
  'bf', // Supercopa (ESP)
  'ca', // Coppa Italia (ITA)
  'cd' // Supercopa (ITA)
]);
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'X-VER': '1.11.7.3'
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getText(url, tries = 3) {
  if (!fetchImpl) throw new Error('No hay un fetch disponible en este entorno.');
  // tope de 20 s por intento y hasta 3 intentos: con mucha carga (noches de Champions)
  // Promiedos a veces no responde a tiempo y antes se caía la vuelta entera
  for (let i = 1; ; i++) {
    try {
      const res = await fetchImpl(url, { headers: HEADERS, signal: AbortSignal.timeout(20000) });
      if (res.status === 404) throw Object.assign(new Error(`Fetch failed 404 for ${url}`), { sinReintento: true });
      if (!res.ok) throw new Error(`Fetch failed ${res.status} for ${url}`);
      return await res.text();
    } catch (err) {
      if (err.sinReintento || i >= tries) throw err;
      await sleep(1500 * i);
    }
  }
}

async function getJson(url) {
  const text = await getText(url);
  return distinguirClubes(JSON.parse(text));
}

const { emptyStats, statsFromStatistics, tiempoReglamentario } = require('./promiedos_stats');
const { calibrarApi, fichaHoraArgentina } = require('./promiedos_time');
const { distinguirClubes, collectTeams, saveTeams } = require('./teams_lib');
const { actualizarTablas } = require('./tablas_lib');
const { verificarFaltas } = require('./verificar_faltas');
const { cuotasEspn } = require('./cuotas_espn');
const EQUIPOS = {};
// Conversor de horarios de la API a hora argentina (Promiedos responde en la zona
// de quien pide; se calibra en cada corrida contra la ficha de un partido).
let CONVERTIR = null;
let BUILD_ID = null;

// start_time llega como "DD-MM-YYYY HH:mm"; lo paso al formato que usa el
// <input type="datetime-local"> de la app: "YYYY-MM-DDTHH:mm".
function parseFechaHora(startTime) {
  if (!startTime) return null;
  const match = startTime.match(/^(\d{2})-(\d{2})-(\d{4}) (\d{2}):(\d{2})$/);
  if (!match) return null;
  const [, dd, mm, yyyy, hh, min] = match;
  return `${yyyy}-${mm}-${dd}T${hh}:${min}`;
}

// El buildId sale de una página pesada de Promiedos; se guarda el último que
// funcionó (data/buildid.json) y se usa si esa página no responde.
const BUILDID_PATH = path.join(__dirname, '..', 'data', 'buildid.json');
async function resolveBuildId() {
  try {
    const html = await getText(`${SITE}${ANCHOR_LEAGUE_PATH}`);
    const match = html.match(/"buildId":"([^"]+)"/);
    if (!match) throw new Error('No se pudo resolver el buildId de Next.js desde Promiedos.');
    try { fs.writeFileSync(BUILDID_PATH, JSON.stringify({ buildId: match[1], fecha: new Date().toISOString() }) + '\n'); } catch (e) { /* no es grave */ }
    return match[1];
  } catch (err) {
    try {
      const guardado = JSON.parse(fs.readFileSync(BUILDID_PATH, 'utf8')).buildId;
      if (guardado) { console.warn(`Promiedos no respondió la página inicial (${err.message}); se usa el buildId guardado ${guardado}`); return guardado; }
    } catch (e) { /* sin guardado */ }
    throw err;
  }
}

async function resolveLeagues(buildId) {
  if (LEAGUE_OVERRIDE.length) {
    return LEAGUE_OVERRIDE.map((id) => ({ id, url_name: null }));
  }

  const data = await getJson(`${SITE}/_next/data/${buildId}${ANCHOR_LEAGUE_PATH}.json`);
  const categories = data?.pageProps?.menuData?.categories || [];

  const leagues = new Map();
  categories.forEach((category) => {
    if (!COUNTRY_WHITELIST.includes(category?.name)) return;
    (category?.items || []).forEach((item) => {
      const link = item?.link || '';
      const name = item?.name || '';
      if (/femenin/i.test(name)) return;
      const leagueMatch = link.match(/\/league\/([^/]+)\/([^/]+)\/?$/);
      if (!leagueMatch) return;
      const [, urlName, id] = leagueMatch;
      if (LEAGUE_ID_EXCLUDE.has(id)) return;
      if (!LEAGUE_ID_INCLUDE.has(id)) return;
      if (!leagues.has(id)) {
        leagues.set(id, { id, url_name: decodeURIComponent(urlName), name, country: COUNTRY_BY_LEAGUE[id] || category.name });
      }
    });
  });

  Object.entries(LIGA_FIJA).forEach(([id, l]) => {
    if (!leagues.has(id) && LEAGUE_ID_INCLUDE.has(id)) leagues.set(id, { id, url_name: l.url_name, name: l.name, country: COUNTRY_BY_LEAGUE[id] });
  });
  return [...leagues.values()];
}

// Nombre de la jornada: "Clausura, Fecha 14" -> "Fecha 14"
function nombreRonda(s) {
  const t = String(s || '').trim();
  if (!t) return null;
  const partes = t.split(',').map((x) => x.trim()).filter(Boolean);
  return partes[partes.length - 1];
}

function normalizeMatch(game, league) {
  const scores = Array.isArray(game.scores) ? game.scores : [0, 0];
  const goles = { l: scores[0] || 0, v: scores[1] || 0 };
  // status.enum: 1 programado, 2 en juego, 3 finalizado.
  // En juego, short_name dice el tramo: "1°" primer tiempo, "ET" entretiempo, "2°" segundo.
  const statusEnum = game?.status?.enum;
  const short = game?.status?.short_name || '';
  const finPartido = statusEnum === 3;
  const enJuego = statusEnum === 2;
  const finPrimerTiempo = finPartido || (enJuego && !/^1/.test(short));
  const minuto = game?.game_time_to_display || (enJuego && game?.game_time > 0 ? `${game.game_time}'` : '');

  return {
    id: `promiedos_${game.id}`,
    local: game?.teams?.[0]?.name || 'Desconocido',
    visitante: game?.teams?.[1]?.name || 'Desconocido',
    fechaHora: CONVERTIR ? CONVERTIR(parseFechaHora(game.start_time)) : parseFechaHora(game.start_time),
    finPrimerTiempo,
    finPartido,
    stats: emptyStats(),
    source: {
      provider: 'promiedos',
      leagueId: league.id,
      leagueName: league.name || league.id,
      country: league.country || COUNTRY_BY_LEAGUE[league.id] || 'Argentina',
      gameUrlName: game.url_name,
      statusShort: short,
      statusEnum: statusEnum ?? null,
      minuto,
      ronda: nombreRonda(game.stage_round_name),
      // ganador según Promiedos (1 local, 2 visitante; incluye definiciones por penales)
      ganador: game.winner === 1 || game.winner === 2 ? game.winner : null
    },
    _needsDetail: finPartido || enJuego,
    _goles: goles,
    _gameUrlName: game.url_name
  };
}

function todayInArgentina() {
  // formato "YYYY-MM-DD", para comparar directo contra fechaHora (que ya
  // viene como "YYYY-MM-DDTHH:mm").
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Argentina/Buenos_Aires',
    year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date());
  return parts;
}

const DAYS_AHEAD = Number(process.env.PROMIEDOS_DAYS_AHEAD || 2);

// Las copas de eliminacion directa (Carabao Cup, FA Cup, Copa Argentina...)
// devuelven en 'latest' la proxima ronda programada, que puede estar meses
// adelante. Los partidos ya terminados se guardan siempre (sirven para los
// promedios historicos); los programados solo se guardan si caen dentro de
// los proximos DAYS_AHEAD dias (hoy inclusive), para seguir teniendo
// partidos para cargar aunque ya se haya jugado todo lo de hoy.
function isRelevantForToday(match, today) {
  if (match.finPartido || match.finPrimerTiempo) return true;
  if (!match.fechaHora) return false;
  const matchDate = new Date(`${match.fechaHora.slice(0, 10)}T00:00:00Z`);
  const todayDate = new Date(`${today}T00:00:00Z`);
  const diffDays = Math.round((matchDate - todayDate) / 86400000);
  // Liga Profesional y Primera Nacional: una semana adelante (en las fases finales los
  // cruces se publican con varios días de anticipación)
  const dias = ['hc', 'ebj'].includes(match?.source?.leagueId) ? 7 : DAYS_AHEAD;
  return diffDays >= 0 && diffDays <= dias;
}

async function fetchLeagueGames(league, today) {
  const url = `${API}/league/games/${league.id}/latest`;
  try {
    const data = await getJson(url);
    const games = Array.isArray(data?.games) ? data.games : [];
    if (!CONVERTIR && games.length) {
      const cal = await calibrarApi(games[0], getJson, SITE, BUILD_ID, league.id);
      if (cal) {
        CONVERTIR = cal.convertir;
        console.log(`Horarios calibrados: zona ${cal.tz}, ajuste API ${cal.delta} min`);
      }
    }
    collectTeams(games, EQUIPOS);
    // Algunos partidos (fases finales) vienen sin nombre de fecha en la lista: se toma de la
    // página de la liga, donde la fase en curso trae su nombre (ej. "Reducido - Cuartos de Final")
    if (games.some((g) => !g.stage_round_name) && league.url_name && BUILD_ID) {
      try {
        const page = await getJson(`${SITE}/_next/data/${BUILD_ID}/league/${encodeURIComponent(league.url_name)}/${league.id}.json`);
        const nombres = {};
        (page?.pageProps?.data?.games?.filters || []).forEach((f) => (f.games || []).forEach((g) => { nombres[g.id] = f.name; }));
        games.forEach((g) => { if (!g.stage_round_name && nombres[g.id]) g.stage_round_name = nombres[g.id]; });
      } catch (e) { /* sin nombre de fecha: la app lo muestra igual */ }
    }
    // Cruces de la fase siguiente que Promiedos muestra antes de crear el partido:
    // vienen sin id y sin horario. Se ignoran hasta que tengan id (si no, aparecen
    // como un partido falso "hoy a las 00:00").
    const matches = games.filter((game) => game && game.id != null && game.id !== '').map((game) => normalizeMatch(game, league));
    const relevant = matches.filter((m) => isRelevantForToday(m, today));
    console.log(`Liga ${league.name || league.id} (${league.id}): ${games.length} partidos en 'latest', ${relevant.length} relevantes (terminados o de hoy)`);
    return relevant;
  } catch (error) {
    console.warn(`No se pudo traer partidos de la liga ${league.id}:`, error.message || error);
    return [];
  }
}

// Canal de TV (Argentina), estadio y árbitro: vienen en game_info de la ficha
function infoDeFicha(game) {
  const info = Array.isArray(game?.game_info) ? game.game_info : [];
  const val = (re) => (info.find((x) => re.test(String(x?.name || ''))) || {}).value || null;
  return { tv: val(/arg\s*tv/i) || val(/\btv\b/i), estadio: val(/estadio/i), arbitro: val(/rbitro/i) };
}
function ponerInfo(match, info) {
  match.source = Object.assign({}, match.source);
  if (info.tv) match.source.tv = info.tv;
  if (info.estadio) match.source.estadio = info.estadio;
  if (info.arbitro) match.source.arbitro = info.arbitro;
}

function actualizarDesdeFicha(match, g) {
  if (!g) return;
  const sc = Array.isArray(g.scores) ? g.scores : null;
  if (sc && sc.length >= 2) match._goles = { l: Number(sc[0]) || 0, v: Number(sc[1]) || 0 };
  const en = g?.status?.enum, short = g?.status?.short_name;
  if (en === 2 || en === 3) {
    match.source = Object.assign({}, match.source, { statusEnum: en });
    if (short) match.source.statusShort = short;
    match.source.minuto = en === 2 ? (g.game_time_to_display || (g.game_time > 0 ? `${g.game_time}'` : match.source.minuto || '')) : '';
    if (en === 3) { match.finPartido = true; match.finPrimerTiempo = true; }
    else if (!/^1/.test(short || '')) match.finPrimerTiempo = true;
    if (g.winner === 1 || g.winner === 2) match.source.ganador = g.winner;
  }
}

async function enrichWithDetail(match, buildId, previo, today) {
  // cuotas del mercado de antes del partido: se conservan (ver scripts/cuotas_espn.js)
  if (previo?.source?.cuotas) match.source = Object.assign({}, match.source, { cuotas: previo.source.cuotas });
  if (!match._needsDetail || !match._gameUrlName) {
    match.stats.goles = match._goles;
    // Programados: la ficha se baja una vez por día para el canal de TV (cambia poco)
    if (previo && previo.source && previo.source.infoDia === today) {
      ['tv', 'estadio', 'arbitro'].forEach((k) => { if (previo.source[k]) match.source[k] = previo.source[k]; });
      match.source.infoDia = today;
    } else if (match._gameUrlName) {
      const gameId = match.id.replace(/^promiedos_/, '');
      try {
        const data = await getJson(`${SITE}/_next/data/${buildId}/game/${encodeURIComponent(match._gameUrlName)}/${gameId}.json`);
        ponerInfo(match, infoDeFicha(data?.pageProps?.initialData?.game));
        match.source.infoDia = today;
        const exacta = fichaHoraArgentina(data);
        if (exacta) match.fechaHora = exacta;
      } catch (error) {
        console.warn(`No se pudo traer la ficha del partido ${match.id}:`, error.message || error);
        if (previo && previo.source) ['tv', 'estadio', 'arbitro'].forEach((k) => { if (previo.source[k]) match.source[k] = previo.source[k]; });
      }
    }
    delete match._needsDetail;
    delete match._goles;
    delete match._gameUrlName;
    return match;
  }
  const gameId = match.id.replace(/^promiedos_/, '');
  const url = `${SITE}/_next/data/${buildId}/game/${encodeURIComponent(match._gameUrlName)}/${gameId}.json`;
  try {
    const data = await getJson(url);
    const exacta = fichaHoraArgentina(data);
    if (exacta) match.fechaHora = exacta; // la ficha trae hora y zona en la misma respuesta
    // La ficha está más al día que el listado de la liga (que Promiedos refresca cada
    // varios minutos): marcador, minuto y estado se toman de acá.
    actualizarDesdeFicha(match, data?.pageProps?.initialData?.game);
    const statistics = data?.pageProps?.initialData?.game?.statistics;
    match.stats = statsFromStatistics(statistics, match._goles, data?.pageProps?.initialData?.game);
    tiempoReglamentario(match, data?.pageProps?.initialData?.game, previo);
    ponerInfo(match, infoDeFicha(data?.pageProps?.initialData?.game));
  } catch (error) {
    console.warn(`No se pudieron traer estadisticas del partido ${match.id}:`, error.message || error);
    match.stats.goles = match._goles;
    // sin ficha: se conserva lo que ya se sabía del tiempo reglamentario
    if (previo) ['stats90', 'foto2T'].forEach((k) => { if (previo[k]) match[k] = previo[k]; });
    if (previo?.source?.alargue != null) match.source.alargue = previo.source.alargue;
  }
  delete match._needsDetail;
  delete match._goles;
  delete match._gameUrlName;
  return match;
}


// ---------- Temporada completa de las ligas europeas (para los % de las apuestas) ----------
// La vuelta normal solo ve la fecha en curso ('latest'). Esto recorre todas las fechas
// de la temporada y agrega los partidos terminados que falten, con sus estadísticas.
// Corre en las vueltas completas, con tope de fichas por vuelta; cuando una liga queda
// completa no se vuelve a revisar hasta el día siguiente.
const HISTORICO_LIGAS = ['h', 'bb', 'bh', 'fhc'];
const HISTORICO_MAX = Number(process.env.HISTORICO_MAX || 120);
async function completarTemporada(leagues, buildId, byId, existing, today) {
  const estado = Object.assign({}, existing.historico || {});
  let fichas = 0;
  for (const league of leagues) {
    if (!HISTORICO_LIGAS.includes(league.id) || !league.url_name) continue;
    if (estado[league.id] === today) continue;
    if (fichas >= HISTORICO_MAX || sinTiempo()) break;
    let page;
    try {
      page = await getJson(`${SITE}/_next/data/${buildId}/league/${encodeURIComponent(league.url_name)}/${league.id}.json`);
    } catch (e) { console.warn(`Histórico ${league.id}: no se pudo leer la página de la liga`, e.message || e); continue; }
    const filtros = (page?.pageProps?.data?.games?.filters || []).filter((f) => f.key && f.key !== 'latest' && /^\d+_\d+_\d+_-?\d+$/.test(f.key));
    let faltan = 0, agregados = 0;
    for (const f of filtros) {
      if (fichas >= HISTORICO_MAX || sinTiempo()) { faltan++; continue; }
      let games;
      try { games = (await getJson(`${API}/league/games/${league.id}/${encodeURIComponent(f.key)}`))?.games || []; }
      catch (e) { faltan++; continue; }
      collectTeams(games, EQUIPOS);
      for (const g of games) {
        if (g?.status?.enum !== 3 || byId.has(`promiedos_${g.id}`)) continue;
        if (fichas >= HISTORICO_MAX || sinTiempo()) { faltan++; break; }
        const m = normalizeMatch(g, league);
        await enrichWithDetail(m, buildId, null, today);
        byId.set(m.id, m);
        fichas++; agregados++;
        if (DELAY_MS > 0) await sleep(DELAY_MS);
      }
      if (DELAY_MS > 0) await sleep(DELAY_MS);
    }
    if (!faltan && filtros.length) estado[league.id] = today;
    console.log(`Histórico ${league.name || league.id}: ${filtros.length} fechas, ${agregados} partidos agregados${faltan ? ' (sigue en la próxima vuelta)' : ' (completo)'}`);
  }
  return estado;
}

// Tiempo máximo por vuelta para las cargas históricas (no deben frenar la actualización en vivo)
const HIST_SEGUNDOS = Number(process.env.HIST_SEGUNDOS || 120);
const FALTAS_SEGUNDOS = Number(process.env.FALTAS_SEGUNDOS || 90);
let HIST_FIN = 0;
const sinTiempo = () => Date.now() > HIST_FIN;

async function run() {
  const buildId = await resolveBuildId();
  BUILD_ID = buildId;
  console.log('buildId:', buildId);

  const leagues = await resolveLeagues(buildId);
  console.log(`Ligas a recorrer: ${leagues.length}`);

  const today = todayInArgentina();
  console.log('Fecha de hoy (Argentina):', today);

  const allMatches = [];
  const existing = fs.existsSync(OUTPUT_PATH)
    ? JSON.parse(fs.readFileSync(OUTPUT_PATH, 'utf8'))
    : { matches: [], bets: [], capitalInicial: 0 };
  // Partidos ya terminados y guardados: no se vuelve a bajar su ficha (no cambian)
  const yaTerminados = new Map((existing.matches || []).filter((m) => m.finPartido).map((m) => [m.id, m]));
  const previos = new Map((existing.matches || []).map((m) => [m.id, m]));
  let fichas = 0, reusados = 0;

  for (const league of leagues) {
    const matches = await fetchLeagueGames(league, today);
    for (const match of matches) {
      const guardado = yaTerminados.get(match.id);
      // Definidos por penales antes de que se separara el tiempo reglamentario: se baja
      // la ficha una vez para saber si hubo alargue (y guardar los 90')
      const revisarAlargue = guardado && /penal/i.test(guardado.source?.statusShort || '') && guardado.source?.alargue == null;
      if (match.finPartido && guardado && !revisarAlargue) {
        allMatches.push(Object.assign(guardado, { source: Object.assign({}, guardado.source, { ronda: match.source.ronda || guardado.source?.ronda }) }));
        reusados++;
        continue;
      }
      await enrichWithDetail(match, buildId, previos.get(match.id), today);
      allMatches.push(match);
      fichas++;
      if (DELAY_MS > 0) await sleep(DELAY_MS);
    }
    if (DELAY_MS > 0) await sleep(DELAY_MS);
  }
  console.log(`Fichas bajadas: ${fichas} (en juego o recién terminados); reutilizados sin bajar: ${reusados}.`);

  // Limpieza de corridas anteriores: partidos programados que quedaron
  // guardados (ej. la proxima ronda de una copa, meses adelante) y hoy ya
  // no son relevantes, mas partidos de ligas que ya no cubrimos. Los
  // terminados de ligas vigentes se conservan siempre.
  const keptExisting = (existing.matches || [])
    .filter((m) => m.id && !/_(undefined|null)$/.test(m.id))
    .filter((m) => !LEAGUE_ID_EXCLUDE.has(m?.source?.leagueId))
    .filter((m) => LEAGUE_ID_INCLUDE.has(m?.source?.leagueId))
    .filter((m) => isRelevantForToday(m, today));
  const dropped = (existing.matches || []).length - keptExisting.length;
  if (dropped > 0) console.log(`Se limpiaron ${dropped} partidos programados viejos que ya no son de hoy.`);

  const byId = new Map(keptExisting.map((m) => [m.id, m]));
  allMatches.forEach((m) => byId.set(m.id, m));

  // Partidos que quedaron "en juego" pero ya no aparecen en la lista de Promiedos (por ejemplo,
  // terminaron después de que el bucle cortó a la noche): se busca su ficha directamente.
  const traidos = new Set(allMatches.map((m) => m.id));
  const haceDosHoras = new Date(Date.now() - 2 * 3600 * 1000);
  const colgados = [...byId.values()].filter((m) => !m.finPartido && !traidos.has(m.id) && m.source?.statusEnum === 2);
  for (const m of colgados) {
    const inicio = m.fechaHora ? new Date(`${m.fechaHora}:00-03:00`) : null;
    if (inicio && inicio > haceDosHoras) continue;
    try {
      const gameId = m.id.replace(/^promiedos_/, '');
      const data = await getJson(`${SITE}/_next/data/${buildId}/game/${encodeURIComponent(m.source.gameUrlName)}/${gameId}.json`);
      const game = data?.pageProps?.initialData?.game;
      if (!game) continue;
      const league = leagues.find((l) => l.id === m.source.leagueId) || { id: m.source.leagueId, name: m.source.leagueName, country: m.source.country };
      const nuevo = normalizeMatch(game, league);
      nuevo.stats = statsFromStatistics(game.statistics, nuevo._goles, game);
      tiempoReglamentario(nuevo, game, m);
      const exacta = fichaHoraArgentina(data);
      nuevo.fechaHora = exacta || m.fechaHora;
      ponerInfo(nuevo, infoDeFicha(game));
      if (!nuevo.source.ronda && m.source.ronda) nuevo.source.ronda = m.source.ronda;
      delete nuevo._needsDetail; delete nuevo._goles; delete nuevo._gameUrlName;
      byId.set(m.id, nuevo);
      console.log(`Partido trabado actualizado: ${nuevo.local} - ${nuevo.visitante} (${nuevo.source.statusShort})`);
    } catch (e) { console.warn(`No se pudo revisar el partido trabado ${m.id}:`, e.message || e); }
  }

  // Definidos por penales que todavía no se revisaron (alargue sí/no y los 90'): una sola vez cada uno
  const porRevisar = [...byId.values()].filter((m) => m.finPartido && /penal/i.test(m.source?.statusShort || '') && m.source?.alargue == null && m.source?.gameUrlName).slice(0, 25);
  for (const m of porRevisar) {
    try {
      const gameId = m.id.replace(/^promiedos_/, '');
      const data = await getJson(`${SITE}/_next/data/${buildId}/game/${encodeURIComponent(m.source.gameUrlName)}/${gameId}.json`);
      const game = data?.pageProps?.initialData?.game;
      if (!game) continue;
      const nuevo = Object.assign({}, m, { source: Object.assign({}, m.source) });
      tiempoReglamentario(nuevo, game, m);
      byId.set(m.id, nuevo);
      console.log(`Revisado alargue: ${m.local} - ${m.visitante}: ${nuevo.source.alargue ? 'con alargue' : 'sin alargue'}`);
    } catch (e) { console.warn(`No se pudo revisar el alargue de ${m.id}:`, e.message || e); }
  }

  // Faltas (desde 20/12/2026): los partidos ya terminados no las tenían guardadas. Se baja
  // otra vez su ficha solo para sumarlas, de a tandas en las vueltas completas, hasta
  // completar la temporada. Si la ficha no las publica se marca para no volver a pedirla.
  if (process.env.RAPIDO !== '1' && process.env.UNA_VEZ !== 'true') {
    const FALTAS_FIN = Date.now() + FALTAS_SEGUNDOS * 1000;
    const sinFaltas = [...byId.values()].filter((m) => m.finPartido && m.stats && m.source?.gameUrlName &&
      ((m.stats.faltas === undefined && !m.source?.sinFaltas) || (m.stats.tiros === undefined && !m.source?.sinTiros)))
      .sort((a, b) => String(b.fechaHora || '').localeCompare(String(a.fechaHora || '')));
    let hechas = 0;
    for (const m of sinFaltas) {
      if (Date.now() > FALTAS_FIN) break;
      try {
        const gameId = m.id.replace(/^promiedos_/, '');
        const data = await getJson(`${SITE}/_next/data/${buildId}/game/${encodeURIComponent(m.source.gameUrlName)}/${gameId}.json`);
        const game = data?.pageProps?.initialData?.game;
        if (!game) continue;
        const s = statsFromStatistics(game.statistics, m.stats.goles, game);
        m.stats.tarjetas = s.tarjetas; // de paso, tarjetas del minuto a minuto
        if (m.stats.faltas === undefined) {
          if (s.faltas) m.stats.faltas = s.faltas;
          else { m.stats.faltas = null; m.source = Object.assign({}, m.source, { sinFaltas: true }); }
        }
        // tiros totales (desde 26/12/2026), mismo completado
        if (s.tiros) m.stats.tiros = s.tiros;
        else { m.stats.tiros = null; m.source = Object.assign({}, m.source, { sinTiros: true }); }
        if (m.stats90 && m.source?.alargue) {
          // sin foto del 2do tiempo con faltas/tiros: a los 90' no hay dato exacto
          if (!m.stats90.faltas) m.stats90.faltas = { l: 0, v: 0 };
          m.stats90.tiros = { l: 0, v: 0 };
          m.stats90.aprox = [...new Set([...(m.stats90.aprox || []), 'faltas', 'tiros'])];
        }
        if (!m.source?.arbitro) ponerInfo(m, infoDeFicha(game));
        hechas++;
        if (DELAY_MS > 0) await sleep(DELAY_MS);
      } catch (e) { /* se reintenta en la próxima vuelta */ }
    }
    if (sinFaltas.length) console.log(`Faltas/tiros completados: ${hechas} de ${sinFaltas.length} partidos terminados que no los tenían.`);
  }

  let historico = existing.historico;
  // las cargas históricas van solo en las vueltas completas del bucle (no en el pedido manual)
  HIST_FIN = Date.now() + HIST_SEGUNDOS * 1000;
  if (process.env.RAPIDO !== '1' && process.env.UNA_VEZ !== 'true') {
    try { historico = await completarTemporada(leagues, buildId, byId, existing, today); }
    catch (err) { console.warn('Falló el histórico de las ligas europeas:', err.message || err); }
  }

  // Correcciones a mano de datos que Promiedos no publica (data/correcciones.json)
  try {
    const corr = JSON.parse(fs.readFileSync(path.join(path.dirname(OUTPUT_PATH), 'correcciones.json'), 'utf8'));
    for (const m of byId.values()) {
      if (corr[m.id]) m.correccion = corr[m.id]; else delete m.correccion;
      // faltas corregidas a mano: mandan y cierran la diferencia entre fuentes
      if (m.correccion?.faltas && m.stats) { m.stats.faltas = m.correccion.faltas; delete m.faltasRevisar; }
    }
  } catch (e) { /* sin correcciones */ }

  // Cuotas del mercado de los próximos partidos (ver scripts/cuotas_espn.js)
  if (process.env.RAPIDO !== '1') {
    try { await cuotasEspn(byId, getJson); }
    catch (e) { console.warn('No se pudieron traer las cuotas:', e.message || e); }
  }

  // Faltas al cierre: se comparan con ESPN (ver scripts/verificar_faltas.js)
  try { await verificarFaltas(byId, getJson, SITE, buildId); }
  catch (e) { console.warn('No se pudieron verificar las faltas:', e.message || e); }

  // Apuestas que carga Claude desde acá (la app las importa una sola vez por dispositivo)
  let apuestasCargar = [];
  try { apuestasCargar = JSON.parse(fs.readFileSync(path.join(path.dirname(OUTPUT_PATH), 'apuestas_cargar.json'), 'utf8')).apuestas || []; }
  catch (e) { /* sin apuestas para cargar */ }

  const out = {
    ...existing,
    apuestasCargar,
    historico,
    matches: [...byId.values()]
  };

  fs.mkdirSync(path.dirname(OUTPUT_PATH), { recursive: true });
  // Tablas de posiciones (Liga Profesional, Primera Nacional y las ligas europeas)
  // En la vuelta rápida (partidos en juego) las tablas se dejan para la vuelta completa
  if (process.env.RAPIDO !== '1') try {
    const slugs = Object.fromEntries(leagues.filter((l) => l.url_name).map((l) => [l.id, l.url_name]));
    if (await actualizarTablas(getJson, SITE, buildId, collectTeams, EQUIPOS, slugs)) console.log('tablas.json actualizado.');
  } catch (err) {
    console.warn('No se pudieron actualizar las tablas:', err.message || err);
  }
  const nEquipos = saveTeams(EQUIPOS);
  if (nEquipos) console.log(`teams.json actualizado (${nEquipos} equipos).`);
  fs.writeFileSync(OUTPUT_PATH, JSON.stringify(out, null, 2), 'utf8');
  console.log(`Se escribieron ${out.matches.length} partidos en total (${allMatches.length} traidos en esta corrida) en ${OUTPUT_PATH}`);
}

run().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
