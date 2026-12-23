// Archivo de temporadas de Argentina: resultados, planteles y tablas.
// Se completa una vez por día (lo ya guardado no cambia, solo se suman los partidos nuevos);
// cuando empieza el año nuevo, la carpeta del año anterior deja de cambiar y queda
// como archivo de esa temporada.
//   data/archivo/argentina/<año>/partidos.json   resultados y estadísticas (Liga Profesional, Primera Nacional, Copa Argentina)
//   data/archivo/argentina/<año>/planteles.json  jugadores (con arqueros) y DT (Liga Profesional y Primera Nacional)
//   data/archivo/argentina/<año>/tablas.json     posiciones
//   data/archivo/argentina/<año>/fixture.json    Liga Profesional para el prode (goleadores, asistentes)
//   data/archivo/argentina/indice.json           temporadas guardadas
const fs = require('fs');
const path = require('path');

const DATA = path.join(__dirname, '..', 'data');
const BASE = path.join(DATA, 'archivo', 'argentina');
const LIGAS = ['hc', 'ebj', 'gea', 'hcif'];

const leer = (f) => { try { return JSON.parse(fs.readFileSync(path.join(DATA, f), 'utf8')); } catch (e) { return null; } };

// Escribe solo si cambió el contenido (sin contar la fecha de actualización)
function guardar(archivo, datos) {
  const sinFecha = (d) => JSON.stringify({ ...d, actualizado: null });
  try {
    const prev = JSON.parse(fs.readFileSync(archivo, 'utf8'));
    if (sinFecha(prev) === sinFecha(datos)) return false;
  } catch (e) { /* no existía */ }
  fs.mkdirSync(path.dirname(archivo), { recursive: true });
  fs.writeFileSync(archivo, JSON.stringify(datos), 'utf8');
  return true;
}

// Una sola vez por día (la primera vuelta completa): lo ya guardado no cambia,
// solo se suman los partidos terminados desde la vez anterior.
const hoy = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Argentina/Buenos_Aires' }).format(new Date());
try {
  const idx = JSON.parse(fs.readFileSync(path.join(BASE, 'indice.json'), 'utf8'));
  if (idx.ultimoArchivo === hoy && process.env.ARCHIVAR_YA !== '1') {
    console.log(`Archivo Argentina: ya se guardó hoy (${hoy}).`);
    process.exit(0);
  }
} catch (e) { /* primera vez */ }

const ahora = new Date().toISOString();
let cambios = 0;
const anios = new Set();

// Resultados: partidos argentinos terminados, por año
// (Promiedos llama "Gimnasia y Esgrima" a tres clubes: se distinguen por la dirección de la ficha)
const GIMNASIAS = { 'gimnasia-la-plata': 'Gimnasia La Plata', 'gimnasia-mendoza': 'Gimnasia de Mendoza', 'gimnasia-jujuy': 'Gimnasia de Jujuy',
  // y "Estudiantes" a dos de la Primera Nacional
  'estudiantes-buenos-aires': 'Estudiantes BA', 'estudiantes-rio-cuarto': 'Estudiantes RC' };
const nombre = (m, i) => GIMNASIAS[String(m.source.gameUrlName || '').split('-vs-')[i]] || [m.local, m.visitante][i];
const matches = leer('matches.json');
const porAnio = {};
for (const m of (matches && matches.matches) || []) {
  if (!m.finPartido || !LIGAS.includes(m?.source?.leagueId) || !m.fechaHora) continue;
  const anio = m.fechaHora.slice(0, 4);
  (porAnio[anio] = porAnio[anio] || []).push({
    id: m.id,
    liga: m.source.leagueId,
    ligaNombre: m.source.leagueName,
    ronda: m.source.ronda || '',
    fechaHora: m.fechaHora,
    local: nombre(m, 0),
    visitante: nombre(m, 1),
    stats: m.stats,
    // para rearmar la fase final y resolver los 90'
    ganador: m.source.ganador ?? null,
    estado: m.source.statusShort || '',
    alargue: !!m.source.alargue,
    arbitro: m.source.arbitro || '',
    ...(m.stats90 ? { stats90: m.stats90 } : {})
  });
}
for (const [anio, partidos] of Object.entries(porAnio)) {
  partidos.sort((a, b) => a.fechaHora.localeCompare(b.fechaHora));
  // se suman a lo ya archivado (matches.json podría limpiar partidos viejos algún día)
  let previos = [];
  try { previos = JSON.parse(fs.readFileSync(path.join(BASE, anio, 'partidos.json'), 'utf8')).partidos || []; } catch (e) { /* nuevo */ }
  const porId = new Map(previos.map((p) => [p.id, p]));
  partidos.forEach((p) => porId.set(p.id, p));
  const lista = [...porId.values()].sort((a, b) => a.fechaHora.localeCompare(b.fechaHora));
  if (guardar(path.join(BASE, anio, 'partidos.json'), { temporada: Number(anio), actualizado: ahora, partidos: lista })) cambios++;
  anios.add(anio);
}

// Pronósticos: resultados, goleadores y asistentes de la Liga Profesional (fixture.json solo
// conserva el año en curso, y la tabla de los torneos de amigos se calcula con esto)
const fixture = leer('fixture.json');
const fixAnio = {};
for (const p of (fixture && fixture.partidos) || []) {
  if (p.estado === 3 && p.fechaHora) (fixAnio[p.fechaHora.slice(0, 4)] = fixAnio[p.fechaHora.slice(0, 4)] || []).push(p);
}
for (const [anio, partidos] of Object.entries(fixAnio)) {
  let previos = [];
  try { previos = JSON.parse(fs.readFileSync(path.join(BASE, anio, 'fixture.json'), 'utf8')).partidos || []; } catch (e) { /* nuevo */ }
  const porId = new Map(previos.map((p) => [p.id, p]));
  partidos.forEach((p) => porId.set(p.id, p));
  const lista = [...porId.values()].sort((a, b) => a.fechaHora.localeCompare(b.fechaHora));
  if (guardar(path.join(BASE, anio, 'fixture.json'), { temporada: Number(anio), actualizado: ahora, liga: 'hc', partidos: lista })) cambios++;
  anios.add(anio);
}

// Planteles: la temporada en curso de players.json
const players = leer('players.json');
if (players && players.temporada && Object.keys(players.jugadores || {}).length) {
  const anio = String(players.temporada);
  const datos = { temporada: players.temporada, actualizado: ahora, jugadores: players.jugadores, entrenadores: players.entrenadores || {} };
  if (guardar(path.join(BASE, anio, 'planteles.json'), datos)) cambios++;
  anios.add(anio);
}

// Tablas: posiciones de las ligas argentinas, en la temporada en curso (la de players.json).
// Promiedos pone sus tablas en cero apenas termina el año (22/12/2026) y así pisó las finales
// de 2026. Por eso, por liga:
//   - tablas en cero no se archivan;
//   - nunca se reemplaza lo guardado por algo con menos partidos jugados;
//   - si son las mismas de la temporada anterior (todavía sin reiniciar), no se copian a la nueva.
const tablas = leer('tablas.json');
const jugados = (liga) => (liga?.grupos || []).flatMap((g) => g.tablas)
  .filter((t) => !/promedio/i.test(t.nombre || ''))
  .reduce((a, t) => a + t.filas.reduce((b, f) => b + (Number(f.valores.GamePlayed) || 0), 0), 0);
const firma = (liga) => JSON.stringify((liga?.grupos || []).flatMap((g) => g.tablas).map((t) => t.filas.map((f) => [f.equipo, f.valores.GamePlayed, f.valores.Points])));
const leerTablas = (anio) => { try { return JSON.parse(fs.readFileSync(path.join(BASE, String(anio), 'tablas.json'), 'utf8')).ligas || {}; } catch (e) { return {}; } };
if (tablas && tablas.ligas && players?.temporada) {
  const anio = String(players.temporada);
  const guardadas = leerTablas(anio), anteriores = leerTablas(players.temporada - 1);
  const ligas = { ...guardadas };
  for (const [id, l] of Object.entries(tablas.ligas)) {
    if (!LIGAS.includes(id)) continue;
    const pj = jugados(l);
    if (!pj || pj < jugados(guardadas[id]) || firma(l) === firma(anteriores[id])) continue;
    ligas[id] = l;
  }
  if (Object.keys(ligas).length) {
    if (guardar(path.join(BASE, anio, 'tablas.json'), { temporada: Number(anio), actualizado: ahora, ligas })) cambios++;
    anios.add(anio);
  }
}

// Índice de temporadas guardadas
let previasIdx = [];
try { previasIdx = JSON.parse(fs.readFileSync(path.join(BASE, 'indice.json'), 'utf8')).temporadas || []; } catch (e) { /* nuevo */ }
const todas = [...new Set([...previasIdx.map(String), ...anios])].sort().map(Number);
fs.mkdirSync(BASE, { recursive: true });
fs.writeFileSync(path.join(BASE, 'indice.json'), JSON.stringify({ actualizado: ahora, ultimoArchivo: hoy, temporadas: todas }), 'utf8');

console.log(`Archivo Argentina: ${cambios ? cambios + ' archivo(s) actualizado(s)' : 'sin cambios'} (temporadas ${todas.join(', ')}).`);
