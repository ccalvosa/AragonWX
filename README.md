# Estaciones de Aragón

Mapa en directo de las estaciones meteorológicas de Aragón y de toda la red automática de
AEMET en España (cada 10 minutos),
SAIH Ebro, Weather Underground, WeatherCloud, Meteoclimatic, Ibericam, Holfuy y AVAMET,
más ríos, embalses, radar, satélite, rayos y webcams.

Es una web estática (GitHub Pages) sin servidor propio. Un workflow de GitHub Actions
descarga los datos cada 10 minutos y los publica en la rama `data`.

## Qué ofrece

- **Ahora**: temperatura actual, máxima y mínima del día; lluvia de hoy, de la última
  hora y de las últimas 24 h; racha máxima; humedad; caudal de los ríos con umbrales de
  aviso y reserva de los embalses (con tendencia).
- **Histórico**: cualquier período (máxima más alta, mínima más baja, medias, lluvia
  acumulada, días de lluvia, helada o calor, racha máxima) a partir del cierre diario.
- **Ficha de estación**: valores del día, calidad del dato, gráfica de las últimas 24 h
  cada 10 minutos (AEMET), de 72 h (ríos y embalses) o de los últimos días (resto).
- **Meteogramas** en cada estación y en cualquier punto del mapa (clic donde no haya
  estación). Los datos vienen de Open-Meteo y se piden desde el navegador:
  - Previsión: AROME France HD 1,3 km e IFS (temperatura, punto de rocío, lluvia,
    viento, racha, dirección y nubosidad), junto a lo observado por la estación.
  - Conjunto ENS: penachos de 51 miembros con percentiles y tabla de probabilidades por
    día (lluvia ≥ 1, 10 y 20 mm; helada; racha ≥ 70 km/h).
  - Cómo ha acertado aquí: en cada estación, sesgo y error de la máxima y la mínima de
    AROME e IFS en los últimos 14 días (previsión emitida el día anterior, de la API de
    pasadas anteriores de Open-Meteo) y días de lluvia acertados.
- **AROME 1,3 km sobre el mapa**: lluvia en 1 h, lluvia acumulada, nieve acumulada
  (cm, 10:1), cota de nieve (termómetro húmedo de +1 °C, de los niveles de presión de AROME
  0,025°), racha y temperatura, con opacidad ajustable
  hora a hora hasta H+51, con animación y el valor de AROME bajo el ratón. Datos
  abiertos de Météo-France (Licence Ouverte 2.0) procesados en Actions y publicados
  en la rama `arome`. En la vista «Aragón» se recorta al contorno de Aragón; el resto, desde «España».
- **HARMONIE-AROME 2,5 km de AEMET sobre el mapa** (segunda pestaña del menú *Modelos*):
  temperatura a 2 m, lluvia en 1 h y acumulada, viento medio a 10 m, racha, y máxima, mínima y
  racha máxima de cada día, hasta H+72, igual que AROME (misma capa, escalas, recorte a Aragón y
  animación). De AEMET OpenData, en la rama `harmonie`.
- **Avisos de AEMET** (Meteoalerta, toda España, cada 30 min): zonas coloreadas por nivel
  (continuas si el aviso está en vigor, discontinuas si es para más tarde), un botón con
  las zonas en aviso en Aragón y el detalle de cada aviso.
- **Resumen del día** en Aragón: extremos (máxima, mínima, lluvia, racha y temperatura
  ahora), ríos en aviso, reserva de los embalses y avisos. Excluye estaciones dudosas u
  ocultas. Se puede filtrar a solo AEMET y SAIH y descargar como imagen (1080×1350) para
  redes sociales.
- **Anomalías** («Anomalía máx.» y «Anomalía mín.»): máxima y mínima de hoy de AEMET
  respecto a su normal diaria (`assets/normals.json`, de `scripts/make_normals.py`:
  media más tres armónicos anuales sobre 1991–2020 si hay ≥ 20 años; si no, todos los
  años disponibles, mínimo 10). La ficha muestra la normal de hoy y la diferencia.
- **Récords de cada estación** en su ficha: máxima y mínima más altas y más bajas, lluvia
  en un día y racha, con su fecha. Para AEMET, de su serie oficial completa
  (aemet-explorer); para el resto, de `history/` filtrado de errores (`records.py`).
  «¡Récord hoy!» si el valor del día ya lo supera. Con menos de un año de datos se llaman
  «Extremos registrados», sin pestañas ni aviso de récord.
- **Móvil** (≤ 820 px): barra inferior con Variable, Radar, Satélite, Modelos, Resumen y Ranking;
  paneles y menús son hojas que suben desde abajo, de una en una (se cierran con ✕ o deslizando
  hacia abajo). La lupa abre el buscador a todo el ancho. Leyenda, barra de tiempo, créditos y
  escala van apilados con los altos que mide `Mobile` (`app.js`). Comparar y el tema están al
  final del panel «Variable»; al comparar dos mapas se usa la disposición compacta, sin barra.
- **App instalable** (PWA: `manifest.webmanifest`, `sw.js`): en el móvil, «Añadir a
  pantalla de inicio». El código se pide siempre a la red primero (sin versiones viejas)
  y la web abre sin conexión; los datos nunca se guardan.
- **Animación** de las últimas 24 h de AEMET cada 10 minutos (estaciones de la zona visible).
- **Comparar** (botón de la barra superior): divide la pantalla en dos mapas que se mueven juntos;
  cada mitad tiene su selector de modo y variable arriba y su panel completo (el segundo mapa es la
  misma web en un iframe, `?pane=2`, que no guarda preferencias).
  **Exportar la comparativa** (⤓ en el selector de arriba, o «Los dos mapas» en el panel de
  exportar): PNG con los dos mapas lado a lado, recortados a la misma zona (Aragón, o península y
  Baleares), cada uno con su título, hora, leyenda (rango común si comparten escala) y, en Aragón,
  su valor en las poblaciones principales que tienen dato en los dos. La ventana principal pide su
  parte al segundo mapa (`MapExportApi.panel`, mismo origen) y compone.
- **Exportar cualquier mapa** («Exportar imagen» bajo la leyenda, siempre): sin interpolación se
  exporta lo que se ve, sea cual sea el mapa: satélite y rayos (EUMETSAT, imagen WMS de la misma
  hora), AROME, radar, avisos de AEMET y las estaciones como puntos de color, con rótulos en las
  poblaciones y los valores destacados (`panel()` en `js/export.js`). Los rótulos de las imágenes
  llevan solo el **municipio** de la estación (columna `mun` de now.json: límite municipal de
  OpenStreetMap, `config/municipios.csv`; las estaciones nuevas se preguntan a Overpass en cada
  pasada, `scraper/aragonwx/mun.py`; `scripts/municipios.py` rehace el CSV).
  Clic en la vista previa del panel: se amplía a pantalla completa; otro clic, a tamaño real (Esc o clic fuera cierra).
- **Exportar imagen** del mapa interpolado (enlace bajo la leyenda): PNG con leyenda, hora y, si se quiere, estaciones: en Aragón, siempre las poblaciones principales (Zaragoza, Huesca, Teruel, Calatayud, Barbastro, Ejea de los Caballeros, Alcañiz y Fraga; Monzón no, que se solapa con Barbastro) con su estación oficial de AEMET —Zaragoza, la del aeropuerto— (`TOWNS` en `js/export.js`), más los valores destacados de ese momento: la más alta ▲ y la más baja ▼ de cada provincia (en «España», de cada zona de 1,5°; en lluvia y racha solo la más alta), primero las más alejadas de lo normal y sin solaparse; solo estaciones dentro del contorno. A la derecha, tabla de la variable del mapa (también en Histórico): las 10 más altas y las 10 más bajas (en lluvia y racha, las 18 más altas), con las mismas estaciones que la interpolación; se puede quitar. En el panel de exportar sale la misma lista: clic derecho (o ×) en una fila quita esa estación del mapa, de la interpolación y de la imagen, como en el Ranking y el Resumen. Las etiquetas que chocan se recolocan.
- **Ranking** de las estaciones de la zona visible del mapa (Aragón, una comarca o toda España).
- **Aragón / España** (botón de la barra superior): por defecto solo Aragón; «España» añade
  las estaciones de AEMET y Meteoclimatic del resto del país, sus avisos, el krigeado nacional
  (con Canarias) y los límites provinciales de toda España (es-atlas, IGN, CC BY 4.0;
  `scripts/make_spain.py`).
- **Capas**: interpolación por krigeado recortada a Aragón (o a toda España en «España»: península y Baleares por un lado y Canarias por otro), radar de Zaragoza,
  satélite MTG (infrarrojo, visible, GeoColor) y rayos MTG-LI de EUMETSAT, webcams
  (propias y de la DGT), red manual de AEMET y límites provinciales.
- **Clima y Nieve Pirineos** (capa «Clima y Nieve Pirineos», solo visible en modo edición): solo la situación de sus estaciones;
  el clic abre la página de cada una en climaynievepirineos.com. 
- **Refugios** (capa «Refugios (partes diarios)», red «Refugios (FAM)»): parte manual diario de los
  refugios de [alberguesyrefugios.com](https://www.alberguesyrefugios.com/datosmeteo) (máxima,
  mínima, precipitación y su forma, espesor de nieve), situados con OpenStreetMap. El parte con
  fecha D cubre de las 10 h de D-1 a las 10 h de D. Para saber a qué día natural pertenecen su
  máxima y su mínima se mira, parte a parte, cuándo ocurrieron en una serie horaria de referencia
  en el refugio (Open-Meteo y, donde hay una estación automática al lado —`tag=ref:<id>`—, su
  temperatura observada); solo se aceptan si son también el extremo de ese día (tolerancia 0,5 °C).
  Van al histórico (modo Histórico y su krigeado) y la mínima de esta madrugada sale como «mínima de
  hoy». La precipitación se apunta a D-1, como en la red manual de AEMET. La ficha enseña los partes
  de 7 días (`refugios.json`) con el día asignado a cada extremo. Detalles en `sources/refugios.py`.
- **Espesor de nieve** (variable «Nieve · Espesor», columna `snow` de `now.json`): del Aneto (Arantec,
  horario) y de los refugios (medido a la hora del parte, 10 h). Sin krigeado: son muy pocas estaciones.
- **Radar de Zaragoza** (AEMET, Perdiguera) desde EUMETNET OPERA (CC BY 4.0):
  reflectividad de alta resolución (exploración Doppler, 500 m hasta 150 km), de
  baja resolución (largo alcance, 1 km hasta 250 km) y velocidad radial, de la
  elevación más baja; cada producto, una imagen cada 10 min; se guardan 24 h y en la web
  se elige animar las últimas 1, 3, 6, 12 o 24 h, con opacidad ajustable. `scraper/aragonwx/radar.py` y el flujo `update-radar`
  (bucle de 1 min) la publican en la rama `radar`; la web pinta cada píxel con su
  celda del radar, sin estirar ni suavizar.
  **Lluvia estimada** de 1, 3, 6, 12 y 24 h con la exploración de largo alcance (24 h guardadas
  en `arch/`): Marshall-Palmer (Z = 200·R^1,6, de 7 a 55 dBZ), sin las celdas de ecos
  fijos (mapa de frecuencia de eco con memoria de ~2 días, `clutter.png`) y corregida
  con un único factor frente a los pluviómetros de AEMET (lluvia de 24 h de `now.json`).
  **Descargar GIF** graba en el navegador la animación de la vista actual (mapa base,
  límites, radar, hora y leyenda) con [gifenc](https://github.com/mattdesl/gifenc).
  Con ventanas largas se queda en 48 imágenes como mucho (una de cada 2, 3…).
- **Krigeado** a resolución de pantalla en cada zoom. En temperatura (actual, máxima
  y mínima) tiene en cuenta la altitud con un perfil vertical LOCAL, no uno único para
  todo el mapa: en cada punto se ajusta una regresión con la altitud ponderada por la
  distancia (~20 km) y por la diferencia de cota (~250 m), robusta y con un gradiente
  −6,5 °C/km como apoyo cuando faltan datos; así una inversión en el fondo del valle del
  Ebro o en una cubeta pirenaica se ve aunque arriba haga más calor. La regresión lleva
  también la posición en el relieve (altitud menos la media del terreno a ±3 km): con
  inversión, los fondos de valle salen más fríos que las laderas de su misma altitud, píxel
  a píxel (~250 m). Las estaciones se agrupan solo en celdas de ~2 km para no mezclar el
  fondo del valle con la ladera. Los residuos se
  krigean en 3D (distancia horizontal + 50 × diferencia de altitud: una estación de valle
  no corrige la ladera de al lado), sin quitar como «atípicas» las estaciones de fondo
  frío. Todo se precalcula en una malla (lat, lon, cota cada 150 m) y cada píxel se
  interpola con la altitud del terreno. Al final, lo que le falte al modelo en cada
  estación (medida − modelo) se corrige solo a su alrededor (~1,5 km y ~120 m de
  desnivel), para que el mapa dé en cada estación lo que mide (p. ej. la charca fría de
  Llanos del Hospital) sin arrastrar las laderas; una estación más fría que su entorno en un
  fondo de valle no se trata como averiada. Validación cruzada (dejar una fuera, días de
  todas las estaciones del año): error medio de la mínima un 6-10 % menor que con la recta/dos tramos
  globales y un 16 % menor en días de inversión. El
  modelo del terreno (`assets/dem.png`, ~250 m) sale de AWS Terrain Tiles (EU-DEM de
  Copernicus y SRTM) con `scripts/make_dem.py`, una sola vez.
  En lluvia (en directo) se quitan los pluviómetros que han estado en la nieve y no la
  han medido (`snowGauges` en `js/app.js`): por encima de la cota de nieve más baja de AROME
  en el periodo (−100 m) o a ≤ 1 °C, y con menos de la mitad que sus vecinas a ≤ 30 km que
  no estaban en la nieve. Los de aficionado no son calefactados y dejaban «huevos fritos».
  Lluvia, racha, humedad y el resto de variables sin altitud: krigeado ordinario LOCAL, cada
  punto con sus 20 estaciones más cercanas, sin agrupar ni descartar estaciones (antes era un
  único sistema de 420 puntos: en «España» las celdas medían ~25 km y una tormenta de
  100 mm desaparecía). Dejando una fuera, lluvia de 24 h del 6/12/2026 en España: error medio
  de 4,6 a 1,7 mm; racha y humedad, igual o algo mejor.
  Racha: las oficiales (AEMET, SAIH, SIAR) pesan más que las de aficionado, que a menudo tienen
  el anemómetro mal expuesto (tejados, patios, ciudad). Cada aficionada lleva un error de medida
  propio en la diagonal del krigeado (`WIND_ERR` = 3 veces la meseta; a igual distancia, una
  oficial pesa ~4-5 veces más), en la misma celda de ~1 km manda la oficial, el filtro de picos
  no quita una oficial y la pepita baja a 0,15. Donde solo hay aficionadas, entre ellas pesan
  igual. 9/12/2026 en Aragón: el mapa se separa de las oficiales 3,1 km/h de media (antes 6,3).
  **Cortes por retraso con el ritmo de cada estación**: cada estación aprende su ritmo habitual de envío
  (media móvil de los intervalos entre datos nuevos, `state["intv"]`) y el límite de «último dato de
  hace N min» es el mayor entre el de su red y 2,5 veces ese ritmo (≤ 3 h): una que sube cada 30-60 min
  ya no pierde el día por llegar con 50 min (Rasal). Y «sin datos» solo cuenta si dura más que ese
  límite. **Histórico**: también se guardan las «extra» de Aragón y su franja (Ecowitt y Meteoclimatic
  descubiertas solas); AEMET sigue en aemet-explorer.
  **Cobertura del día** (`cover_qc`): una estación que hoy no da datos hasta la tarde (apagada por la
  mañana) no tiene la mínima del día si su primer dato es posterior a las 9 h, ni la máxima si es
  posterior a las 14 h: se ocultan y no van al histórico. Solo en las redes que sí seguíamos esa mañana
  (≥ 50 % de sus estaciones vistas antes de las 9 h); no en AEMET.
  **Lecturas sueltas erróneas en la máxima y la mínima que calculamos nosotros** (Ecowitt, WeatherLink…:
  fuentes sin extremos propios): una lectura que salta más de 6 °C desde la anterior no entra en los
  extremos ni sale como temperatura actual hasta que la siguiente la confirme (a ≤ 3 °C; un 0,0 exacto no
  lo confirma otro 0,0). Y `tn_qc`: una mínima calculada por nosotros más de 6 °C por debajo de la
  mediana de sus vecinas (≤ 15 km, |Δz| < 200 m, ≥ 4) se oculta (`tqv`, motivo en `gap`) y no va al
  histórico; las que dan su propia mínima (dolinas, fondos de valle) no se tocan. El 11-12-2026 había
  25 (0,0 °C en Huesca, Zaragoza, Tarazona… con vecinas a 8-10 °C).
  **Valores fijos y estaciones paradas** (`stuck_qc` en `build.py`, columnas `sq`/`sqv`): si la
  temperatura de una estación está congelada hoy, se oculta todo lo que da (racha, viento, dirección,
  humedad, lluvia, presión), no solo la temperatura; y en cualquier estación, la racha, el viento medio,
  la racha del momento o la humedad que no cambian ni una décima en 48 h se ocultan (salvo humedad
  ≥ 98 %, que con niebla persistente puede durar). Se ven con «Sin control de calidad» y la ficha dice
  por qué.
  **Dirección del viento** (columnas `wd`: dirección del viento medio actual, y `gd`: la de la racha
  máxima del día; de dónde viene, en grados). AEMET da las dos (`dv` y `dmax` de sus diezminutales: la
  de la racha es la `dmax` del diezminutal de la `vmax` máxima); WU (`winddir`), WeatherCloud
  (`wdiravg_current`), Holfuy (`avg_dir`), Meteoclimatic (`azimuth`), SIAR (`DirViento`), SAIH (`SMDVI`)
  y WeatherLink (`windDirection`) dan la del momento, y la de la racha es la del viento en la lectura en
  que se vio subir la racha máxima: media vectorial (ponderada por la velocidad) de las direcciones del
  viento medio de nuestras lecturas de la última hora, solo con 2 o más lecturas con viento (≥ 3 km/h)
  y coherentes (R ≥ 0,8); si no, esa racha queda sin dirección. Las flechas salen también en los grupos
  de estaciones (dirección media si es clara, R ≥ 0,7) y nunca en las de calidad de viento deficiente. Ecowitt, Ibericam, AVAMET y Arantec no
  dan dirección. En calma no se publica. Variable nueva **«Viento medio»** (`ws`) (las estaciones con calidad de viento deficiente no salen nunca, aunque se
  marque «Mostrar datos de calidad dudosa»; solo con «Sin control de calidad») y flechas de dirección
  en las etiquetas de la racha y el viento medio, la ficha y el ranking.
  **Cerros y muelas** (`fitWind`): una estación en lo alto de una pequeña elevación (Andorra-Horcallana
  +43 m sobre la media del terreno en 2 km, Caspe +38-53 m, Borja, Alfaro, Huesca Aeropuerto, Lanaja…)
  mide más racha que su entorno. Con la prominencia (altitud real − media del MDT en 2 km, positiva y
  hasta 60 m) se ajusta su efecto con los residuos de la tendencia (0-250 km/h por km; con los datos del
  11-12-2026, 138: +1,4 km/h por cada 10 m), se quita a las estaciones antes de krigear y se suma en cada
  píxel según su propia prominencia. Prueba: alrededor de Andorra a 4 km, 63-65 km/h en vez de 66-68;
  de Caspe, 60-62 en vez de 62-64; en lo alto, algo más que antes.
  **Anisotropía** (`dirField` en `js/kriging.js`): con las direcciones se hace un campo del eje del
  flujo (rejilla de 0,1°, media de ángulos dobles ponderada por velocidad, distancia —35 km— y oficial
  ×3) y en el krigeado de la racha y el viento medio la distancia se mide más corta a lo largo del
  viento y más larga en perpendicular (razón hasta 2,5 si todas las direcciones coinciden y sopla
  ≥ 30 km/h): los ojos de buey se alargan en la dirección del viento. Prueba sintética: a 15 km de
  una oficial de 100 km/h rodeada de 40 km/h, 64 km/h a lo largo del viento y 50 en perpendicular
  (56 sin dirección).
  Las **urbanas de aficionados** (`urbanWind` en `js/app.js`: dentro del área urbana de Zaragoza, o con
  ≥ 5 estaciones de aficionados distintas a ≤ 1,5 km; no las oficiales ni Holfuy) pesan mucho menos:
  `WIND_URB_ERR` = 15 en el krigeado y peso 0,2 en la tendencia con el relieve, y en la misma celda de
  ~1 km mandan las no urbanas. Sin mástil y entre edificios, miden bastante de menos.
  Además, con el relieve (`fitWind` en `js/kriging.js`): en cada sitio, regresión ponderada de la
  racha frente a la altitud y la exposición (altitud menos la media del terreno a ±10 km: positiva
  en crestas, negativa en fondos de valle) con las estaciones a ~25 km (oficiales ×4), atraída hacia
  la pendiente de todo el día donde hay pocas; el resto se kriga y se suma, y se pinta píxel a píxel
  con el MDT como la temperatura. Si en un valle que canaliza (el Ebro con cierzo) el fondo registra
  más, la pendiente local sale negativa; en el Pirineo, positiva. Límites: pendientes acotadas
  (−15 a +25 km/h por km de altitud), sin extrapolar más de 300 m por encima de la estación más alta
  del entorno y nunca por debajo de 0. Histórico oct-dic 2026 (109 días, dejando una fuera): las
  rachas suben de mediana 3 km/h por 1000 m (8 en días de viento); error en las oficiales de 3,88 a
  3,75 km/h; la mejora de verdad está en cumbres y crestas sin estación.
- **Lluvia groseramente errónea, oculta** (`scraper/aragonwx/rainqc.py`, en cada pasada; columna
  `rq` de now.json con el motivo, «Lluvia oculta» en la ficha). Se compara cada pluviómetro con sus
  vecinos y con la lluvia del radar de Zaragoza en el mismo periodo:
  - *muy alta*: más de 4 veces el máximo de los pluviómetros a ≤ 3 km + 8 mm (con la zona seca), o
    más de 3 veces el de los de ≤ 20 km + 10 mm si el radar no ve ahí ni el 40 % (un chubasco que
    solo ha pillado a esa estación se queda); no hay tope absoluto: solo cuenta la comparación;
  - *seca*: 0 mm con los vecinos (≤ 15 km) mojados (mediana ≥ 3 mm, ≥ 80 % con ≥ 1 mm, ninguno seco
    a ≤ 3 km) y el radar viendo lluvia ahí; sin radar, mediana ≥ 5 mm (6 en mayo-octubre) y ≥ 90 %;
  - *poca lluvia aislada* (1,5-10 mm con todos los pluviómetros a ≤ 10 km en ≤ 0,3 mm): solo si el
    radar, al día, no ve nada ahí;
  - *salto*: la lluvia del día sube ≥ 1 mm en una sola pasada (≤ 20 min) y ninguno de sus ≥ 3
    vecinos a ≤ 8 km que estaban transmitiendo sube nada en ±1 h (manguera, riego, golpe). En
    mayo-octubre, solo si el radar de esa hora no ve nada. También si sube ≥ 2 mm y ≥ 4 veces lo que
    más ha sumado una vecina en ±1 h (llovizna o niebla alrededor y milímetros de golpe aquí), salvo que
    el radar vea al menos un tercio de eso (en mayo-octubre, sin radar al día no se marca). No se aplica a AEMET, SAIH, SIAR, CyNP ni a
    las redes que llegan por lotes. Para ello se guarda en cada pasada la serie del día de cada
    estación (state.rainqc.ser); la ficha enseña a qué horas ha sumado lluvia (columna `pj`);
  - *pluviómetro muerto*: una vez al día, con el histórico de 60 días, las que dan 0 mm en ≥ 3 días
    de lluvia de sus vecinos; quedan ocultas hasta que vuelvan a recoger (≥ 0,5 mm).
  Lo marcado sigue oculto el resto del día y no llega al histórico. La lluvia de 24 h se revisa
  aparte. Los partes de los refugios no se tocan. El histórico anterior se limpió con
  `scripts/limpia_lluvia.py` (sin radar; ~0,6 % de ~506 000 valores); lo quitado está en
  `history/lluvia_qc.json` (donde el bucle apunta también, al cerrar cada día, lo que ha ocultado,
  con su valor real: lo usa la detección de pluviómetros muertos) y
  `python3 scripts/limpia_lluvia.py --deshacer` lo repone. (2907 valores tras quitar el tope de 300 mm.)
- **Control de calidad de las rachas** (`gust_qc` en `build.py`; columnas `gq` el motivo y `gqv` el
  valor; se oculta en directo y en el histórico). Una tormenta (reventón) puede dar una racha altísima en
  una sola estación, así que no se oculta nada si el radar ve tormenta cerca (≥ 5 mm en 24 h a ≤ ~10 km)
  ni, en mayo-octubre, si no hay radar al día. Sin tormenta: más de 200 km/h (160 por debajo de 1500 m)
  sin que ninguna vecina llegue al 60 % de eso, o ≥ 60 km/h y a la vez más de 2,5 veces la mediana de sus
  vecinas a ≤ 25 km + 25 y más de 1,5 veces la mayor de ellas + 15. El 239,8 km/h de Weather Underground
  (su valor de error) se oculta siempre. AEMET no se toca.
- **Animación del satélite y los rayos en el mapa:** al reproducir se precarga una imagen por momento del
  tamaño de la vista (GetMap de EUMETSAT, 6 a la vez; `SatPre` en `js/app.js`) y la animación espera a que
  esté la siguiente (en la barra, «Cargando imágenes n/m…»); con las teselas WMS, al cambiar de hora rápido no
  daba tiempo a cargarlas. Al mover el mapa se vuelve a las teselas y se precarga la vista nueva.
- **Control de calidad de la humedad** (`hum_qc` en `build.py`; columnas `hq` y `hqv`; en cada pasada):
  se oculta la humedad de 0-3 % (sensor averiado) y la que está más de 45 puntos por debajo de la mediana de
  sus vecinas a ≤ 15 km con altitud parecida (no en AEMET: por encima de una inversión puede ser real).
  También se puede ver con «Sin control de calidad».
- **Hora de la racha máxima, la máxima y la mínima** (columnas `gt`, `xt`, `nt`: la lectura en que la
  vimos subir o bajar; si no se vio, `fill_times` la busca en la serie de hoy de cada 10 min, obs10.json
  para AEMET y series.json para el resto), en el ranking y en la ficha.
- **Mover estaciones arrastrándolas** (modo edición, `Editor.dragged`): con el editor abierto las estaciones del mapa se pueden arrastrar; al soltar sale un aviso con la distancia y las coordenadas nuevas y hay que confirmar («Mover aquí»; si se cancela vuelve a su sitio). Se anota como cambio pendiente de latitud y longitud (y provincia si cambia), que se guarda con «Guardar».
- **«Sin control de calidad»** (en la leyenda, con la temperatura —actual, máxima, mínima y anomalías—, la lluvia de hoy, 1 h o 24 h, la racha y la humedad; activado por defecto). En la temperatura vuelven las repetidas (la misma en varias redes), las marcadas como deficientes y la máxima/mínima de los días con cortes o la temperatura congelada (columna `tqv` de `now.json`: lo que oculta el bucle). Al tocar una estación que el control oculta, la ficha dice por qué: vuelve a enseñar la
  lluvia o la racha que oculta el control automático (columna `rqv` de now.json, con borde rayado) y la interpolación
  no quita los pluviómetros en la nieve; para comparar en días de lluvia. No se recuerda al recargar.
- **AROME: máxima y mínima previstas de cada día** (`arome.py`, `tx_HH.png`/`tn_HH.png` con HH la
  hora de la pasada de las 12:00 locales de ese día): la más alta y la más baja de la temperatura a 2 m
  de cada hora de la pasada (hora peninsular), solo para los días que la pasada cubre al menos de 6 a
  18 h (con 51 h de alcance, hoy y mañana; si falta el principio del día, se indica). Botones «Máxima
  del día» y «Mínima del día»; la barra de tiempo pasa de día en día. Igual, la **racha máxima del día** (`gx_HH.png`, la más
  alta de las rachas de cada hora; botón «Racha máx. del día»).
  **Día en curso** (`carry_history`): las horas de hoy anteriores al inicio de la pasada se toman de las
  pasadas anteriores (la más reciente manda) y se publican como `ht_<hora UTC>.png` (temperatura) y
  `hg_<hora UTC>.png` (racha), que la siguiente pasada vuelve a arrastrar; así la máxima, la mínima y la
  racha máxima de hoy salen con el día entero (la etiqueta dice hasta qué hora vienen de pasadas
  anteriores: `daycover` lleva un tercer número).
- **Exportar animación** (menús del radar y del satélite; `js/animexport.js`): la animación de la vista
  actual como **vídeo MP4** (H.264 con WebCodecs y mp4-muxer: WhatsApp lo reproduce siempre) o **GIF**,
  a velocidad lenta, normal o rápida, y si se quiere con los valores de las estaciones de AEMET en el
  mismo momento de cada imagen (temperatura, humedad, racha, lluvia en 1 h o acumulada desde el inicio;
  de obs10.json, cada 10 min, últimas 24 h). «Compartir» abre el menú del sistema (WhatsApp) donde el
  navegador lo permite; si no, se descarga y se arrastra al chat. Un navegador no puede copiar un vídeo
  ni un GIF al portapapeles. Las opciones se recuerdan. Las estaciones que se pintan son todas las del mapa (con sus redes, filtros y repetidas quitadas), agrupadas igual que en el mapa según el zoom (el grupo enseña la mediana): AEMET sale de `obs10.json` y el resto de `series.json`, que guarda cada pasada las últimas 24 h de todas las estaciones de Aragón cada 10 min (`scraper/aragonwx/series.py`). **WhatsApp envía los archivos GIF como imagen
  fija**: para WhatsApp, siempre el MP4 (si el navegador no tiene H.264 en WebCodecs, se graba el lienzo
  con MediaRecorder en MP4).
- **Botones de radar, satélite y modelos**: un clic enciende con la última opción usada (la primera vez:
  radar en baja resolución, satélite GeoColor, modelo temperatura) y abre su menú; otro clic apaga. La
  flecha ▾ solo abre el menú.
- **Ninguna variable** (Variable → Mapa limpio): sin estaciones ni interpolación, para ver bien los
  avisos, el radar, el satélite o el modelo; se recuerda.
- **Repetidas en directo** (`dupes.live`): las estaciones nuevas sin histórico (p. ej. la misma en
  Ecowitt y WU) se detectan cada pasada: a ≤ 3 km, con lectura casi a la misma hora y temperatura,
  máxima, mínima (±0,1) y humedad (±1) iguales en ≥ 4 temperaturas distintas. Cuentan las ~40 últimas
  lecturas (×0,95 cada una): con **nombre parecido** (comparten una palabra propia, no «sur», «centro»,
  «zaragoza»…) basta con coincidir en el 85 % de las lecturas claras, también cuando solo coinciden la
  máxima y la mínima y la actual difiere ≤ 0,5 °C (dos redes leyendo el mismo sensor a minutos
  distintos); con nombres distintos, además, temperatura exacta en el 70 % de todas las lecturas (en un
  día nublado y uniforme las vecinas de una ciudad coinciden en los extremos). Una estación «igual» a más
  de 3 no se empareja, y dos grupos solo se juntan si al menos la mitad de sus parejas lo son, hasta 5
  estaciones (antes, por encadenamiento, llegó a juntar 16 de Zaragoza). Se unen a los grupos del
  histórico, y la repetida se quita en todas las variables.
- **Pluviómetros con error sistemático** (`rainqc.RAIN_OFF`): su lluvia no se enseña nunca. Linas de
  Marcuello (WU ILOARR1: el doble que sus vecinas en 444 días con lluvia) y Escatrón (WU IESCAT5: no se
  pone a cero cada día). Quitados también del histórico (`limpia_lluvia.py --solo-fijas`, deshacible).
- **Gráficas sin zoom**: la rueda y el dedo desplazan la ficha, no la gráfica.
- **Panel**: las secciones *Redes* y *Capas* se pliegan (flecha del título) y se recuerda cómo se
  dejaron; también se recuerda si se estaba en doble pantalla, que se vuelve a abrir al entrar.
- **Doble pantalla fluida**: durante el arrastre el otro mapa solo se desplaza (sin redibujar) y el
  zoom se anima a la vez en los dos; al soltar se redibujan las capas.
- **Límites provinciales** con un halo de contraste debajo (claro en tema claro, oscuro en el oscuro),
  visibles sobre interpolación, radar, satélite o relieve; también en las imágenes exportadas (en
  Aragón, el contorno de sus tres provincias).
- **Poblaciones fijas de las imágenes**: Zaragoza, Huesca, Teruel, Calatayud, Barbastro, Ejea, Alcañiz,
  Fraga, Jaca (AEMET 9201X) y Tarazona (9299X). Salen siempre: si su estación oficial no tiene dato
  (p. ej. máxima/mínima ocultas por huecos en la serie del día), la mediana de las estaciones de la
  localidad (mismo municipio y a menos de 6 km) con un asterisco explicado al pie; si no hay ninguna,
  solo el nombre.
- **Controles en la leyenda** (junto a «Exportar imagen»): *Interpolación* (sí/no), *Ocultar
  estaciones* (el de la capa que se ve: interpolación, radar, satélite o AROME) y *Ocultar imagen*
  (quita la interpolación, el radar, el satélite o el modelo para ver solo las estaciones).
- **Satélite hacia atrás**: animación de las últimas 1, 3, 6, 12 o 24 h (cada 10 min hasta 6 h y
  cada 30 min en 12 y 24 h), recordada en el navegador.
- **Filtros del radar** (reflectividad; recordados en el navegador): *quitar los menores de 10 dBZ* (ecos débiles: llovizna muy floja, nubes o ruido; desmarcado por defecto), *quitar los dBZ negativos* (< 0
  dBZ) y *quitar ecos fijos y píxeles sueltos*: las celdas con eco más del 50 % del tiempo en ~7 días sin lluvia
  (parques eólicos, montañas; `clutter.png` de radar.py); las manchas de menos de 60 km² sobre celdas
  con eco al menos un 8 % del tiempo; las manchas sueltas de menos de 12 km² (salvo núcleo ≥ 35 dBZ y
  más de 4 km²), y las rayas finas a lo largo de un rayo o arcos de una celda (interferencias). También en el GIF y en la imagen exportada.
  El mapa de ecos fijos (`clutter.png`, media de ~7 días) **solo aprende donde no llueve**: las celdas a ≤ 15 km de
  una estación con ≥ 0,5 mm hoy o en 24 h no se actualizan (con lluvia de retención persistente en el Pirineo la lluvia
  se aprendía como eco fijo; en diciembre de 2026 el mapa se reinició por eso). Con lluvia en una estación a ≤ 15 km
  tampoco se quitan las manchas pequeñas sobre celdas con eco a menudo, y de las sueltas solo los puntos (< 4 km²).
  Activado por defecto; desmarcándolo se ve el radar tal cual. En la **lluvia estimada** el servidor
  publica también el acumulado sin quitar los ecos fijos (`r{h}h_*.png`, clave `raw` de `acc.per`), que es
  el que se enseña con el filtro desmarcado.
- **Lluvia, aguanieve o nieve** (casilla del menú del radar, apagada por defecto; solo en reflectividad): cada celda
  se pinta con la paleta de su fase en superficie, calculada con las estaciones. Ver «Fase de la precipitación».
- **Ocultar las estaciones** también con el satélite y, en el radar, siempre visible en su menú.
- **Cortes de nuestras lecturas** (redes como el SAIH, que solo dan el dato del momento y cuya
  máxima y mínima calculamos nosotros): si el bucle se queda > 1 h sin leerlas, la máxima (mínima)
  se sigue publicando si queda al menos 1,5 °C por encima (debajo) de la temperatura de justo antes
  y justo después de cada corte: el extremo no pudo estar en ese tramo. Si no, se oculta como antes.
- **Termómetro cortado**: si una estación sigue transmitiendo pero sin temperatura más de 20 min
  (con máxima o mínima del día de la fuente, p. ej. Weather Underground), ese día no se publican su
  máxima ni su mínima (corte de alcance «temp» en `day_gap`), como con cualquier otra interrupción.
- **Lluvia que puede haber sido nieve** (interpolación en directo): los pluviómetros calefactados
  (AEMET, Clima y Nieve Pirineos y SAIH) no se quitan nunca y, si algún pluviómetro ha estado por
  encima de la cota de nieve de AROME, pesan mucho más: los demás llevan un error de medida propio
  (4 veces la meseta los que estaban en la nieve, 1 el resto). (La trama rayada por encima de la cota
  de nieve se quitó en diciembre de 2026.)
- **Anomalía de la máxima y la mínima** también en las estaciones no oficiales
  (`scraper/aragonwx/anoms.py`, una vez al día; columnas `xn`/`nn` y `xq`/`nq` de now.json): las
  normales diarias de AEMET (`assets/normals.json`) se interpolan a cada estación con el relieve
  (altitud y posición topográfica a 3 y 10 km, regresión local y residuos; por encima de la más
  alta de las estaciones de AEMET cercanas no se extrapola, se baja con 6 °C/km la máxima y 4 °C/km
  la mínima: en el Pirineo no hay normales de AEMET por encima de ~1300 m) y se corrigen con el
  histórico de la estación: la mediana, en los últimos ~120 días, de lo medido menos lo esperado
  (normal interpolada + anomalía del día de las estaciones de AEMET cercanas, de `recent.json` de
  aemet-explorer); con ≥ 30 días y estable. Probado con las estaciones de AEMET como si fueran de
  aficionado (82 de Aragón, 9/12/2026): error de la normal de la máxima 0,65 → 0,56 °C y de la
  mínima 0,98 → 0,51 °C (las inversiones salen en el desfase de cada sitio). En el mapa, las que
  solo tienen la normal interpolada llevan borde punteado y en la ficha «≈ …, poco fiable»; en la
  interpolación de la anomalía pesan menos (error propio 1 o 3 veces la meseta).
- **«Polos del frío» de Ibericam** (Ababuj, Alfambra, Aguilar, Cedrillas-Las Ventanas, Fortanete-Las
  Dehesas, Jarque, Javalambre, La Cespedosa, El Portero, Las Motorritas, Hoyalta, Torrijas-La Nava,
  Valdelinares-Collado, Cuarto del Prado y pistas, Villar del Cobo-Dolina; `COLD_SPOTS` en `js/app.js`):
  en hondonadas y dolinas, no representan lo de alrededor; en la temperatura y sus anomalías pesan algo
  menos en la interpolación (error propio de media meseta en el krigeado y 2/3 del peso en el perfil con
  la altitud).
- Filtros por rango de valores (mínimo y máximo que pone el usuario), por red y por calidad; ranking; búsqueda (`/`); tema claro/oscuro;
  enlaces directos a una estación (`#ta/9434`).
- **Velocidad de la animación en el mapa:** el botón «×1» de la barra de tiempo (radar, satélite, AEMET 24 h y AROME) cambia la velocidad entre ×1, ×2, ×3 y ×4; clic: más rápida (de ×4 vuelve a ×1), clic derecho: más lenta. Se recuerda en el navegador.

## Cómo funciona

```
config/*.csv ──► scraper (GitHub Actions, cada 10 min) ──► rama data: now.json, obs10.json,
                                                                       hydro.json, webcams.json
                                       └── al cambiar de día ──► main: history/AAAA-MM.json
index.html + js/ ◄── lee los JSON de raw.githubusercontent.com
```

| Fuente | Cómo se descarga |
|---|---|
| AEMET | Solo la API OpenData, todas las estaciones de España: `diezminutal/todas` + `todas` (serie de 24 h cada 10 min, como en aemet-explorer). Máxima, mínima, racha y lluvia del día salen de esa serie |
| SAIH Ebro | API JSON de mapas (temperaturas, meteorología, embalses, aforos) y tabla de pluviometrías |
| SAIH Segura | JSON de su visor (`obtener_datos.php`), 3 peticiones: lluvia de 1 h, de 24 h y temperatura/humedad. Solo en «España», sin histórico. Estaciones en `config/espana/segura.csv`. Máxima, mínima y lluvia de hoy con nuestras lecturas (`sources/segura.py`). CC BY-SA 4.0 |
| Weather Underground | API de weather.com (actual en cada pasada, resumen diario cada 30 min) |
| Weather Underground (España) | Red aparte de la de Aragón (`WUES`): estaciones en `config/espana/wunderground.csv`, workflow propio `wu-es.yml` (cada 12 min) → rama `wu-es`. Solo en «España»: nunca entra en el krigeado, el control de calidad ni el histórico de Aragón (`ES_SOURCES` en `build.py`) |
| WeatherCloud | `device/stats` (JSON) |
| Holfuy | JSON del widget |
| Meteoclimatic | feed XML de toda España (una petición; coordenadas del RSS cada 6 h); la ficha HTML solo si falta |
| Ibericam, AVAMET | HTML de la ficha de cada estación |
| AVAMET (España) | Red aparte de las 3 de Aragón (`AVAMETES`): API de climatoclab (CSIC), estaciones en `config/espana/avamet.csv` (sin las que ya llegan por otra red). Los últimos 40 min en cada pasada; máxima, mínima y racha del día con todas las lecturas. Solo en «España» (`ES_SOURCES`) |
| Clima y Nieve Pirineos | Una petición: la portada de estaciones (marcadores de su mapa de Leaflet, con coordenadas y datos). Estaciones `cynp-<página>` en `config/stations.csv` |
| Refugios | Una petición a la página de datos (tablas de 7 días por refugio); se corrige el histórico con `hist_patch_ref` |
| Arantec (Aneto) | Panel público de Arantec Cloud (Ubidots): su clave pública de ~1 h, solo las variables del dispositivo del Aneto (`tag=` en `notes`), cada 20 min |
| Ecowitt | Mapa de ecowitt.net con una cuenta (secretos `ECOWITT_USER` / `ECOWITT_PASS`; sin ellos no se descarga): `index/get_geojson_data` por cuadrantes (~10 peticiones), temperatura en cada pasada y lluvia del día y humedad cada 30 min. Máxima y mínima con nuestras lecturas (sin racha). Las del mapa que no están en la lista salen como «extra» |
| DGT | DATEX II de cámaras |

No se usa Selenium: una pasada completa tarda unos 20 segundos.

**Reglas de calidad** (las mismas de antes):
- Sin datos en 6 h, la estación sale como *offline*.
- La temperatura actual se descarta si tiene más de 30 min (en todas las redes) o si queda
  fuera de la máxima y la mínima.
- **Días con cortes**: si una estación ha tenido hoy cualquier interrupción, no se publican
  su máxima, mínima, lluvia ni racha del día (ni en el mapa ni en el histórico; la ficha
  dice «Día incompleto» y el motivo). Cuenta como corte (`day_gap` en `build.py`):
  · AEMET, SIAR y Arantec, que dan la serie del día: un hueco en ella (en AEMET, 10 min sin
    diezminutal ni máxima/mínima horaria); en el SIAR no cuenta la primera hora local, que
    nunca se pide;
  · el resto: una pasada en la que su último dato tiene más de 45 min (60 en Meteoclimatic,
    SAIH y CYNP), o en la que no llega mientras su red sí responde;
  · máximas y mínimas calculadas con nuestras lecturas (SAIH, Ecowitt, WeatherLink…): más de
    ese tiempo sin lecturas, también si el que se paró fue nuestro bucle. Este corte es nuestro,
    no de la estación: solo se ocultan la máxima, la mínima y la racha que calculamos nosotros
    (y la lluvia de las estaciones con «lluvia recalculada»); la lluvia del día que acumula la
    propia estación se sigue publicando.
  En AEMET, SIAR y Aneto (que dan la serie del día) un dato atrasado no marca el día: se oculta
  mientras tanto y vuelve al llegar la serie; los cortes los marcan sus huecos. El Aneto (Arantec
  publica con 2-5 h de retraso) nunca sale en temperatura actual, pero sí su máxima, mínima, racha
  y lluvia hasta la hora de su último dato (si este tiene menos de 6 h).
  Una vez marcado, el día queda incompleto aunque la estación vuelva (un corte nuestro pasa a
  ser completo si después también falla la estación). Los diarios oficiales
  del SIAR siguen corrigiendo después el histórico.
- Se descartan los valores imposibles.
- **Temperatura congelada** (el mismo valor durante 6 h mientras sus vecinas varían ≥ 1,5 °C):
  no se publica su temperatura actual mientras siga así, ni su máxima y su mínima de todo ese
  día (tampoco en el histórico); la ficha dice «Día incompleto (temperatura congelada)». El
  aviso sigue saliendo en el editor por si se quiere marcar como Deficiente.
- Las columnas `q_*` de `config/stations.csv` (*Contrastada* / *Deficiente*) se ponen a
  mano. Los datos deficientes se ocultan salvo que se active «Mostrar datos de calidad
  dudosa». La temperatura actual se oculta si la máxima **o** la mínima es deficiente
  (es el mismo sensor).
- **Nombres:** la web enseña «Nombre (RED, 1234 m)». Si la fuente no da la altitud, se toma la
  del modelo digital del terreno en sus coordenadas (`scraper/aragonwx/elev.py`, mismos
  `assets/dem*.png` que el krigeado) y se marca con «≈» (columna `ae` de now.json).
- **Clic en el mapa**, con cualquier mapa base: globo con la altitud del punto (MDT de Copernicus
  a 90 m, API de elevación de Open-Meteo; si no responde, el MDT de la web, `Interp.altAt`,
  ≈ 250 m), sus coordenadas y «Ver la previsión aquí».
- **Clic derecho** (pulsación larga en el móvil): medir distancias. Cada clic derecho añade un
  punto (dos puntos, línea recta; más, un trayecto con la distancia acumulada en cada punto). Los
  puntos se arrastran; un clic sobre uno lo quita. «Deshacer», «Borrar» o Esc (`Measure` en
  `js/app.js`). La medición va por encima de las estaciones; se ignoran los clics derechos al
  mover el mapa y los que caen a menos de 12 px del punto anterior (pulsación larga doble).
- **Estaciones repetidas** (la misma en varias redes, `scraper/aragonwx/dupes.py`, una vez al
  día con el histórico de los últimos 45 días): a ≤ 10 km, máxima y mínima casi iguales
  (≥ 85 % de los días a ≤ 0,35 °C, mediana ≤ 0,15 °C, ≥ 7 días) y la misma lluvia los días
  que llueve (≥ 75 %). No se borran de la lista: van en `now.json` (`dup`, grupos en orden
  de preferencia) y la web enseña solo una de cada grupo, que es también la única que usa
  el krigeado. En la ficha se dice con cuál está repetida.
  Las muy próximas (≤ 1 km con nombre parecido, o ≤ 150 m aunque no se parezca) se dan por repetidas
  con solo 3 días en común si en todos coinciden máxima y mínima a ≤ 0,1 °C, en el histórico y también en
  directo (`dup_day` en `state.json`: cada pasada apunta si hoy coinciden; 3 días sí y ninguno no en los
  últimos 10), sin pedir lecturas a la misma hora (Meteoclimatic publica con retraso). Así las nuevas
  (Ecowitt, Meteoclimatic…) dejan de salir dobles en unos días en vez de semanas.
- **Nombres de aparato** («EasyWeatherPro-C27EBF», «GW3000A-431ECF»…, sobre todo en Ecowitt):
  `scraper/aragonwx/names.py` quita el modelo, la MAC y la versión; si queda algo con sentido se
  usa eso y, si no, la población más cercana (`config/places.csv`: núcleos de OpenStreetMap,
  descargados una vez). El nombre original va en la columna `n0` y sale en la ficha. Un nombre
  normal (por ejemplo, el puesto a mano en el editor) no se toca.

**Lluvia**:
- Las estaciones con `tz_shift=1` reinician el contador a otra hora. Para ellas, la lluvia
  del día se calcula sumando incrementos entre pasadas.
- La lluvia de 1 h y de 24 h sale de esos incrementos, salvo en AEMET, donde se usan sus
  datos de 10 minutos y horarios.
- **Interpolación de España de cerca** (temperatura y rachas, zoom ≥ 7,5): la zona visible se recalcula con la resolución de Aragón
  (terreno a 0,0025° en `assets/dem_es/`, nodos cada 0,04° / 0,03°) en un Web Worker (`js/interp-worker.js`, `Interp.refiner`); mientras
  llega se ve la general (terreno a 0,01°). Teselas: `python scripts/make_dem.py es_fino`.
- Las fuentes sin máxima ni mínima propias (el SAIH) usan los extremos de nuestras lecturas.

## Estructura

- `index.html`, `css/style.css`, `js/app.js`, `js/scales.js` (escalas y variables),
  `js/kriging.js` (krigeado ordinario, solo con Aragón y su entorno): la web, con Leaflet (y Plotly bajo demanda).
- `config/stations.csv`: la red. Columnas `id, source, name, prov, lat, lon, alt, link,
  model, notes, q_tmax, q_tmin, q_prec, q_wind, tz_shift, kind, active`. Para añadir una
  estación basta con una fila nueva. Las automáticas de AEMET del resto de España no
  necesitan fila: entran solas desde la API. En las del SAIH con temperatura, `notes` lleva
  `tag=<señal>`.
- `config/reservoirs.csv`, `config/gauges.csv` (umbrales de aviso), `config/webcams.csv`.
- `scraper/aragonwx/`: `build.py` (orquestador) y `sources/` (una fuente por fichero).
- `history/AAAA-MM.json`: cierre diario (máxima `x`, mínima `n`, lluvia `p`, racha `w`).
- `scripts/migrate_old.py`: migración única desde el script anterior (`0124_v2.py`).
- `.github/workflows/data.yml`: bucle de descarga y publicación.

## Puesta en marcha

1. **Secrets** (Settings → Secrets and variables → Actions): `AEMET_API_KEY`.
   Opcional: `WU_API_KEY`.
2. **Actions** (Settings → Actions → General → Workflow permissions): *Read and write*.
3. **Pages** (Settings → Pages): *Deploy from a branch* → `main` / `/ (root)`.
4. Lanzar los workflows una vez a mano (Actions → update-data, update-arome y
   discover-stations → Run workflow). Los dos primeros se relanzan solos; el de
   sugerencias corre cada día.
5. **Dominio propio** (opcional): en Settings → Pages → Custom domain, poner
   `estacioneszgz.meteozgz.eu`. En el DNS de meteozgz.eu, crear un `CNAME` de
   `estacioneszgz` a `ccalvosa.github.io`.

## HARMONIE-AROME 2,5 km (`scraper/aragonwx/harmonie.py`)

AEMET OpenData, `/api/modelos/numericos/harmonie/pb/pasada/{00|06|12|18}/alcance/{0..72}/parametro/{p}/formato/grib`
(clave `AEMET_API_KEY`). Cada petición da un `.tar.gz` con un GRIB1 (tabla local 253) de una pasada,
un alcance y un parámetro, de **la última pasada de esa hora** (no se puede pedir fecha; la fecha va en
el nombre del fichero). Se usan 11 (temperatura: el mensaje de 2 m), 61 (precipitación acumulada),
33-34 (viento u/v a 10, 80 y 100 m; hay que pedirlos juntos, `33-34`, sueltos dan 400) y 228 (racha
máxima de la última hora). Rejilla lat/lon de 0,025° (30,5–48°N, 19,5°O–9,75°E, filas de sur a norte;
Península y Baleares, sin Canarias), recortada a 35–44,5°N, 10,5°O–5°E y guardada en los mismos PNG
que AROME (+ `wind_HH.png`, km/h). La máxima, la mínima y la racha máxima del día salen igual que en
AROME (`daily_extremes`/`carry_history`, con las horas de hoy de la pasada anterior).

Una pasada se da por completa cuando su H+72 ya está en OpenData (unas 4 h después). Su workflow,
`.github/workflows/harmonie.yml` (**update-harmonie**), es un bucle como el de AROME: cada 10 min mira
si hay una pasada nueva (1 petición), la baja (4 peticiones por hora, ~17 MB, unos 6–7 min en total) y
la publica en la rama `harmonie` (~27 MB).

**Archivo para HARMONIE-AROME-Aragón** (`scraper/aragonwx/harmonie_arch.py`): AEMET no guarda pasadas viejas, así
que de cada pasada de 12Z y 18Z se guarda la noche siguiente sobre Aragón (recuadro del MDT, rejilla nativa de
0,025°): T2m, viento a 10 m, nubosidad total y T a 850 hPa a las 18, 21, 00, 03, 06 y 09 h locales, mínima, máxima y
mínima de la noche, y lluvia de la noche y del día (`runs/<día>_<HH>z.npz`, ~0,4 MB). Va a la rama `harmonie-mos`
con commits que se suman (nunca push forzado), desde el 18-12-2026. Las medidas ya están en la rama `mos`.

**HARMONIE-AROME-Aragón** (`scraper/aragonwx/mos_kf_h.py`, en pruebas, modo edición): el filtro de Kalman de
AROME-Aragón (`mos_kf.py`, mismas columnas, constantes y filtro) con HARMONIE a 250 m como base en lugar de AROME:
mínima de la pasada de 12Z de la víspera (si falta, 18Z), interpolada al MDT y llevada a la altitud real con
−6,5 °C/km desde un relieve suavizado a 5 km. Aprende desde cero con los días archivados. Corre en `mos-kf.yml`
detrás de AROME-Aragón (si falla, no le afecta) y publica en la rama `mos-kf-h` (fc/D.png, fc/D_harm.png = HARMONIE
a 250 m, fc/D_st.json, summary.json con la verificación frente a HARMONIE, AROME y AROME-Aragón). En la web, segunda
pestaña de la caja de mínimas previstas (`js/mos.js`); no prevé niebla.

## AROME 1,3 km (`scraper/aragonwx/arome.py`)

Los paquetes horarios de Météo-France (`SP1`, `SP2`) cubren toda Francia a 0,01°. No se
descargan enteros: se leen las cabeceras de cada mensaje GRIB con peticiones de 160 bytes
y luego solo se bajan la temperatura, la racha y las tres precipitaciones acumuladas
(unos 16 MB por hora). Se recortan a España dentro del dominio de AROME (37,5–45°N, 10,5°O–5°E: todo salvo el
extremo sur peninsular y Canarias) y se guardan en su rejilla nativa de 0,01°, sin
reproyectar ni interpolar, como PNG de 8 bits con el valor codificado. La web pinta cada
píxel de la pantalla con el valor de la celda nativa que lo contiene, así que al acercar se
ve la resolución real del modelo, con las mismas escalas que las estaciones.

Una pasada se publica cuando tiene las 52 horas o, si se queda atascada o es más corta,
cuando llega al menos a H+23 y lleva una hora sin ficheros nuevos.

Va en su propio workflow, `.github/workflows/arome.yml` (**update-arome**), separado de
las estaciones: un bucle que cada 10 min mira si hay una pasada nueva completa (cada 3 h,
H+00 a H+51), la procesa (unos 3 min, con un máximo de 8 por vuelta) y la publica en la
rama `arome` (~30 MB). Dependencias en `scraper/requirements-arome.txt`.

## Fase de la precipitación (`scraper/aragonwx/fase_precip.py`)

Distingue lluvia, aguanieve y nieve sobre el radar, al estilo del «Rain or Snow» del Servei Meteorològic de
Catalunya (Casellas et al. 2021, doi:10.1016/j.jhydrol.2020.125780 y doi:10.1002/qj.4121). El radar es de
polarización simple: solo dice dónde precipita. La fase sale de las estaciones:

1. Ta y Td de AEMET, SAIH y SIAR (Td de Ta y HR, Magnus/Lawrence 2005), la lectura más cercana en ±30 min. Clima y
   Nieve Pirineos entra solo con Ta. Se descartan HR < 5 o > 100 %, Td > Ta y lo que se sale de rango.
2. Regresión lineal con la altitud + IDW de los residuos, a 0,01° (~1 km), con `assets/dem_es.png`.
3. Tw con la ecuación psicrométrica y la presión estándar a la altitud de cada celda.
4. Esquema de `CONFIG`: `dt_tw` (nieve si Tw ≤ 1,2 °C, lluvia si ≥ 1,5 °C; el de por defecto), `dt_ks`
   (Koistinen-Saltikoff: nieve si p ≥ 0,58, lluvia si ≤ 0,40) o `combinado` (si no coinciden, aguanieve).

Todos los parámetros (fuentes, ventana, umbrales, colores…) están en `CONFIG`; al cambiarlo se rehacen las 24 h.
`update-data` publica en la rama `data`, carpeta `fase/`, una rejilla cada 10 min y `manifest.json`; `js/radar.js` la
cruza con cada celda del radar, después del filtro de ecos fijos. Por debajo de 10 dBZ, gris (sin clasificar). A rayas,
**incierta**: a más de 30 km de una estación con humedad o fuera de su rango de altitudes ± 300 m.

**Aficionados**: apagados (`usar_aficionados_ta`). Validación cruzada del 20-12-2026 en las oficiales (un solo
día): con ellos el EAM de Td sube de 0,81 a 0,95 °C y el de Ta por encima de 1000 m, de 0,80 a 0,91 (0,83 filtrados).

**Limitaciones**
- Solo usa información de superficie: no detecta capas cálidas en altura ni la lluvia engelante.
- Los umbrales varían de un episodio a otro. Los de Tw eran 0,7 y 1,0 °C y se subieron a 1,2 y 1,5 °C el 20-12-2026
  porque nevaba en Jaca con Tw de 1,1 °C: es un ajuste con un solo episodio, no una calibración.
- Lejos del radar el haz va alto (unos 2300 m a 100 km y 3500 m a 150 km): puede haber virga o que el viento desplace
  la precipitación antes de llegar al suelo.
- Con inversiones, el gradiente único con la altitud es malo lejos de las estaciones; en Francia casi todo es incierto.

**Pruebas**: `python -m unittest discover -s tests`. **Diagnóstico** (PNG de Ta, Td, Tw, fase e incertidumbre, y tabla
por estación, de cualquier hora de las últimas 24 h; necesita matplotlib):
`python scripts/diag_fase.py --datos out --hora 2026-12-20T13:10 --salida diag`.

## SAIH desde GitHub Actions

saihebro.com no acepta conexiones desde GitHub Actions. El workflow lo intenta
directamente y, si no responde en 6 s, prueba estas alternativas por orden.

**1. Worker de Cloudflare** (`cloudflare/saih-proxy.js`):

1. En el panel de Cloudflare: Workers & Pages → Create → Worker. Pegar el fichero y
   desplegar.
2. En el Worker: Settings → Variables and Secrets → secreto `PROXY_TOKEN` (una cadena
   larga aleatoria).
3. Comprobar que responde:
   `curl -H "X-Proxy-Token: <token>" https://<worker>.workers.dev/api/pluviometrias/getTablaPluviometrias`
4. En GitHub, crear los repository secrets `SAIH_PROXY_URL` (`https://<worker>.workers.dev`)
   y `SAIH_PROXY_TOKEN`. Relanzar el workflow.

**2. Relé** (si el SAIH también bloquea a Cloudflare): datos crudos de la rama `saih`. Esa rama la publica
`aragonwx.saih_relay`, que corre en cualquier máquina que llegue al SAIH y pueda
hacer push al repo:

```bash
git clone git@github.com:ccalvosa/AragonWX.git && cd AragonWX/scraper
pip install -r requirements.txt
# crontab -e
*/10 * * * * cd /ruta/AragonWX/scraper && python3 -m aragonwx.saih_relay --push >> /tmp/saih_relay.log 2>&1
```

Si el relé lleva más de 40 min sin publicar, el SAIH se queda sin datos. Los embalses
y aforos conservan entonces su último valor, marcado como antiguo.

## Editor de la red (altas, bajas y calidad desde la web)

En el pie del panel de control, **Editar la red** pide una contraseña y activa el editor:

- **Ficha de cada estación:** nombre, calidad por variable (*Contrastada* / *Deficiente*),
  problema de hora, modelo, notas, posición y **dar de baja** o reactivar. Las bajas
  desactivan la estación (`active=0`), no la borran, así que su histórico se conserva.
- **Alta:** red e identificador. «Comprobar en la red» verifica que la estación responde y
  rellena nombre, coordenadas, altitud y enlace (WU, Meteoclimatic, Holfuy; en WeatherCloud
  hay que situarla en el mapa). También se puede hacer clic en el mapa → «Añadir una
  estación aquí».
- **Sugerencias:** las estaciones nuevas que encuentra cada día `discover-stations`
  (`scraper/aragonwx/discover.py`) en Wunderground, Meteoclimatic y Holfuy, con la
  distancia a la más cercana de la red y un aviso de posible duplicado (< 300 m).

Los cambios se acumulan en el navegador y **Guardar los cambios** los sube juntos en un
único commit a `config/stations.csv`. Entran en el mapa en la siguiente vuelta del bucle
(≤ 10 min). Quien edita no necesita cuenta de GitHub: escribe el Worker de Cloudflare
`aragonwx-admin` (`cloudflare/admin.js`), que guarda el token.

Puesta en marcha del Worker (panel de Cloudflare → Workers & Pages → Create → Worker
`aragonwx-admin`):

1. Pegar `cloudflare/admin.js` y desplegar.
2. En GitHub → Settings → Developer settings → Fine-grained tokens, crear un token con
   acceso **solo al repositorio AragonWX** y permiso **Contents: Read and write**.
3. En el Worker → Settings → Variables and Secrets: secretos `GITHUB_TOKEN` (el token) y
   `ADMIN_PASSWORD` (la contraseña del editor).

El Worker solo puede tocar `config/stations.csv`. Además comprueba la cabecera, rechaza
borrados masivos y detecta si alguien ha guardado entre medias.

## Histórico diario

- **AEMET:** no se guarda aquí. La web lee las series oficiales de
  [aemet-explorer](https://ccalvosa.github.io/aemet-explorer/) (`js/aemethist.js`):
  - `recent.json` para los últimos ~120 días;
  - `daily.json` (rama `obs`) para los provisionales de los últimos días;
  - para periodos más antiguos, la serie completa de cada estación de Aragón, que solo se
    descarga entonces.
- **Wunderground:** rellenado desde enero de 2024 con `scripts/backfill_wu.py` (resúmenes
  diarios de la API de WU) y, desde entonces, con el cierre de cada día.
- **SAIH, WeatherCloud, Meteoclimatic, Ibericam, Holfuy y AVAMET:** no tienen histórico
  público. Se acumula desde que el bucle cierra cada día (máxima, mínima, lluvia y racha) en
  `history/AAAA-MM.json`.

## Control de calidad automático (`scraper/aragonwx/qc.py`)

En cada pasada se compara cada estación con sus vecinas. No oculta nada por su cuenta:
deja sugerencias en `qc.json`, que aparecen en el editor (pestaña **Sospechosas**) y como
aviso en la ficha de la estación.

- **Temperatura actual, máxima y mínima:** diferencia con la mediana de hasta 12 vecinas a
  menos de 20 km y con altitud parecida (|Δz| < 300 m), sin corregir por altitud. Avisa si
  supera max(4 °C, 3·σ robusta de las vecinas); 4,5 °C en la mínima.
- **Temperatura congelada:** el mismo valor durante más de 6 h mientras las vecinas cambian.
- **Lluvia:**
  - marca lluvia y ninguna vecina recoge;
  - 0 mm con las vecinas mojadas (pluviómetro atascado);
  - acumulados desproporcionados.
- **Racha** muy por encima de las vecinas y **humedad** imposible (≤ 3 %).

Un aviso solo se sugiere si se repite al menos 6 pasadas hoy (≈ 1 h) o en 2 días de la
última semana.

**Sesgo sistemático** (`rehab.bias()`, una vez al día): con el histórico de los últimos 14
días cerrados se compara cada día la máxima, la mínima, la lluvia y la racha de cada
estación con la mediana de sus vecinas fiables, y se avisa de las que se apartan siempre
hacia el mismo lado aunque sea poco (el control en directo solo ve más de 4 °C):
- máxima ≥ 1,5 °C por encima (sensor al sol) o ≥ 2 °C por debajo; mínima ≥ 2 °C por encima
  (pared, ciudad) o ≥ 2,5 °C por debajo; en ≥ 8 días y el 80 % de ellos hacia ese lado. Si
  la estación está a ≥ 100 m de la altitud media de sus vecinas, se dice en el aviso;
- lluvia: en ≥ 4 días de lluvia (≥ 10 mm en las vecinas) recoge menos del 60 % o más
  del 170 %, o nada (pluviómetro atascado o que no tiene);
- racha: en ≥ 5 días de viento, la mitad o menos que sus vecinas o más del doble;
- máxima o mínima congelada (casi siempre el mismo valor).
Se guarda en el estado (`qc_bias`) y cada pasada lo añade a `qc.json` (con `daily: true`),
sin las variables ya deficientes o descartadas. En el editor salen con la etiqueta «Sesgo».

En el editor:
- **Deficiente** pone la calidad de esa variable a *Deficiente* (**Todo deficiente** si la
  estación tiene varias).
- **Descartar** añade `qc-ignore=<variable>` a las notas de la estación, para no volver a
  avisar de esa variable.
Cada aviso marcado se queda en la lista con su estado y «deshacer»; una barra al pie del
panel (también en las fichas) guarda todo junto en un único commit. Lo guardado se recuerda
40 min en el navegador para no volver a proponerlo mientras el bucle lo recoge.

**Revisión de las deficientes** (`scraper/aragonwx/rehab.py`, `rehab.json`, una vez al día;
pestaña **Deficientes** del editor). Cada variable marcada *Deficiente* se compara día a día,
en los últimos 14 días cerrados de `history/`, con la mediana de sus vecinas fiables:
- máxima y mínima: ≤ 20 km y |Δz| < 300 m; día bueno si |diferencia| ≤ max(2 °C, 2·σ);
  «parece recuperada» con ≥ 8 días, ≥ 90 % buenos, |sesgo| ≤ 0,7 °C y ningún día a más de
  2,5 °C hacia el lado del fallo (por encima en la máxima, por debajo en la mínima);
- lluvia: solo los días con lluvia en las vecinas (≥ 3 y ninguno malo) o en los que marca
  ≥ 3 mm con las vecinas secas;
- racha: días con mediana ≥ 20 km/h, razón con la mediana entre 0,65 y 1,5;
- una serie congelada nunca se da por buena.
El botón **Quitar «Deficiente»** deja la variable sin valorar. En invierno, cuidado con la
máxima: un sensor al sol apenas se pasa con el sol bajo.

## Estado y avisos

- **`estado.html`:** estado de cada red (estaciones con dato en las últimas 24 h, última vez
  que funcionó), de AROME, de las sugerencias y del control de calidad. Enlace en el pie del
  panel del mapa.
- **Avisos en el bucle:** si una red lleva más de 1 h caída o con menos de la mitad de lo
  habitual, el bucle abre una incidencia «[alerta] …». Llega por correo y se cierra sola al
  recuperarse.
- **`watchdog`** (cada 30 min): si los datos llevan más de 40 min sin actualizarse o AROME
  más de 9 h sin publicar, relanza el workflow y abre una incidencia.

## Desarrollo local

```bash
pip install -r scraper/requirements.txt
export AEMET_API_KEY="..."
(cd scraper && python -m aragonwx.build --out ../out --history-dir ../history)
python -m http.server 8000      # → http://localhost:8000 (lee out/ y history/)
```

`--only AEMET,SAIH` limita la pasada a esas fuentes (útil para probar).

La **interpolación** del mapa nunca usa datos de calidad deficiente, aunque se vean con «Mostrar datos de
calidad dudosa» o «Sin control de calidad».

Los **anillos de las estaciones sospechosas** (rojo/azul) son una capa del modo edición, «Anillos de estaciones
sospechosas», apagada por defecto: se enciende sola al abrir la pestaña «Sospechosas» del editor y se
recuerda (localStorage) hasta que se apague.

## Proyecto AROME-Aragón (modo edición): mínimas

Modelo propio de temperatura mínima para Aragón, basado en AROME y ajustado con nuestras estaciones
(`scraper/aragonwx/mos.py`, `js/mos.js`; solo visible en el modo de edición: Capas → «AROME-Aragón»).
Aprende solo cada día comparando lo previsto con lo medido.

- **Archivo de AROME** (rama `mos`, `arome/`): para cada día, de la última pasada disponible el día anterior
  (15Z; si no, 12Z: la de 18Z llega a Météo-France pasada la medianoche, así que AROME y nuestro modelo se
  comparan a la misma hora de emisión, la víspera, con la misma pasada), la mínima (0-24 h local, 0,01°) y la noche (`DÍA_night.npz`, 0,05°: viento a 10 m,
  nubes bajas, medias y altas y humedad, media de las 21, 00, 03 y 06 h). Météo-France guarda ~15 días
  de pasadas: reconstruido desde el 28-11-2026.
- **Observaciones** (`obs/DÍA.json`): todas las redes con control de calidad (sin deficientes en la
  mínima, una por grupo de repetidas), también AEMET (de `daily.json` de aemet-explorer, días con ≥ 22 h)
  y las «extra»; prioridad: histórico cerrado > AEMET > now.json.
- **Comprobar el error en el mapa**: «Error de AROME-Aragón» / «Error de AROME» (previsto − medido) pone en
  cada estación su error (etiqueta con la escala de anomalía; tooltip con lo medido y las dos previsiones),
  oculta las demás etiquetas y, con «Interpolar el error», lo reparte (gaussiana de 12 km, en blanco lejos
  de las estaciones; sin Ecowitt, que sale con borde discontinuo). Al pasar el cursor por la previsión se
  ven a la vez AROME-Aragón, AROME y su diferencia.
- **Qué aprende**: solo de mínimas sin calidad «Deficiente» (marca actual) y sin la red Ecowitt
  (`EXCLUDE_NETS`, hasta revisar la calidad de sus mínimas; se siguen guardando en `obs/`).
- **Error de cada día**: observada − AROME explicada por el relieve (diferencia entre el MDT real y el
  relieve suavizado de AROME; posición topográfica a 1, 3 y 10 km) más el resto repartido con una
  gaussiana de 12 km; en cada píxel de 250 m.
- **Tipo de noche** (Aragón, de AROME): radiativa (calma y despejada: inversión probable), ventosa (y su
  componente: cierzo, bochorno…), nubosa, nieblas o estratos, mixta.
- **Previsión para T** = AROME(T) + Σ pesos × [patrón del error de ayer si la noche se parece a la de
  ayer, y si no; error medio de ayer; patrón de los días anteriores; patrón × cambio de masa de aire;
  noche radiativa (local: (1 − nubes)·exp(−viento/3 m/s)) y radiativa × hondonada a 1, 3 y 10 km y ×
  relieve real − relieve de AROME; viento × relieve; nubosidad; patrón × inversión observada ayer].
  Los pesos se reaprenden cada día con todos los días verificados (mínimos cuadrados ponderados, días
  recientes más, 0,97 por día; con cresta hacia unos de partida, fuerte en los términos de la noche
  —necesitan semanas con noches distintas— y menor en la persistencia).
- **Verificación** por días, redes, tipo de noche y fondos de valle, con la inversión observada, la de
  AROME y la nuestra. Con 12 días (29-11 a 10-12-2026): EAM 1,53 °C frente a 1,71 de AROME, mejor en 11
  de 12 días.
- **Operación**: en el flujo de AROME (`arome.yml`), cada 3 h: archiva, rehace la previsión de hoy y
  mañana (`fc/DÍA.png`, `fc/DÍA_arome.png`: AROME a 250 m con −6,5 °C/km) y `summary.json`; rama `mos`
  con un único commit (push forzado).
- **Página**: capa (nuestro, AROME a 250 m o diferencia) y «Resumen» (próximas noches, verificación por
  redes, tipo de noche y día, y lo aprendido).

### Versión 3 (diciembre de 2026)

- **AROME 0,025° hora a hora** (`mos_data.night25`, `arome/DÍA_n25.npz`): de la misma pasada, cada 2 h de
  18 h de la víspera a 6 h: T y punto de rocío a 2 m, viento a 10 m, nubes bajas/medias/altas, capa
  límite, T a 100 m (HP1, con búsqueda por interpolación en el GRIB: ~2 s), onda larga descendente y
  nieve nueva. Rasgos: noche radiativa hora a hora, horas de calma y despejadas, viento mínimo y medio,
  nube baja y depresión del punto de rocío al amanecer, inversión prevista (T100 − T2), capa límite,
  onda larga. El tipo de noche sale de aquí.
- **Relieve fino** (`mos_static.py` → `assets/mos_static.npz`, se calcula una vez): factor de cielo
  visible (16 direcciones, 3 km), hondonadas cerradas (inundación del MDT), drenaje del aire frío
  (acumulación de flujo D8), usos del suelo de ESA WorldCover 10 m (árboles, matorral, cultivo, ciudad,
  suelo desnudo, agua) y agua o regadío en 2 km; y la **climatología de nieblas** del satélite
  (`--fogclim N`: noviembre-febrero de los últimos N inviernos, 8, 9 y 10 UTC).
- **Nieve en el suelo**: NOAA IMS 1 km (`snow/DÍA.png`, se usa la de hace 2-3 días, la última publicada).
- **Niebla observada**: satélite MSG (EUMETSAT, WMS: máscara de nubes y altura de la cima) bajado al
  relieve: niebla donde hay nube baja (cima < 2200 m) y el terreno está por debajo de la cima; a las 8, 9 y
  10 UTC (`sat/DÍA.png`, % de horas; en blanco bajo nubes medias o altas). Con luz: de noche la máscara de
  nubes de MSG confunde la niebla con el suelo frío (el 8-12-2026 daba niebla en 10 estaciones del llano
  frente a 276 con las imágenes de la mañana). En las noches radiativas, bajo la niebla AROME acierta o
  se queda corto de calor, y en despejado se queda corto de frío unos 2 °C: de ahí el término radiativa × niebla.
- **Modelo de niebla**: regresión logística con cresta (sobre la climatología) aprendida con el satélite
  de los días anteriores (3000 píxeles de Aragón por día): nube baja × saturación de AROME, horas de
  calma y despejadas, inversión, capa límite, viento, niebla de la noche anterior, hondonada, altitud,
  agua/regadío, cultivo y nieve. Mapa `fc/DÍA_fog.png`; se verifica (Brier, POD, FAR, CSI) frente al
  satélite y frente a AROME solo. Su probabilidad entra en la mínima.
- **La tarde**: cada pasada guarda en `eve/DÍA.json` la T y el punto de rocío de las 18, 20 y 22 h de la
  víspera (de `series.json`); el error de AROME, el enfriamiento de la tarde medido frente al previsto y
  el error del punto de rocío se reparten como el error del día y entran en la previsión. **Misma hora de
  emisión que AROME**: solo cuentan las horas medidas antes de que esté disponible la pasada de base
  (`RUN_LAG_H`: ~5 h 45 min tras su hora; 15Z → ~21:45 local: las 18 y las 20 h; 12Z → las 18 h), así
  que AROME y nuestro modelo se comparan con la misma información. La previsión de un día queda **congelada** como se emitió
  la víspera (`fc/DÍA.json`): las pasadas del propio día no la rehacen. De 19 a 23 h (hora local) el modelo se
  recalcula cada hora.
- **Un ajuste por tipo de noche**: además de los pesos comunes, cada tipo de noche (radiativa, ventosa,
  nubosa, niebla, mixta) tiene desviaciones propias en los términos físicos, con una cresta fuerte hacia
  cero (solo se separan cuando hay bastantes noches de ese tipo).
- **Base: AROME llevado al relieve real** (−6,5 °C/km entre el relieve suavizado de AROME y el MDT de 250 m,
  igual que «AROME a 250 m»), también en las estaciones; el modelo aprende las desviaciones. Lo aprendido con
  «relieve real − relieve de AROME» solo actúa por debajo (valles y hondonadas: aire frío que AROME no ve) y la
  posición topográfica (sobre la media a 1, 3 y 10 km) se limita por arriba al rango de las estaciones
  (`T_CAP`: 140, 200 y 250 m). Antes partía del AROME sin corregir y una recta aprendida con estaciones de
  valle, prolongada hacia arriba, calentaba las cumbres (+4,7 °C/km: el Aneto a −8,4 °C frente a −14,0) y
  dejaba su forma en los bloques de 1,3 km de AROME. La verificación sigue comparando con AROME tal cual.
- Se sigue calculando la v2 en los mismos días para comparar (columna «v2» del resumen).
- En el mapa funciona como una variable: al encenderla el mapa pasa a «Ninguna variable» (elegir una variable
  de arriba la apaga; al apagarla vuelve la de antes), con su leyenda (la diferencia con una escala propia,
  `mosdiff`: blanco solo entre −0,2 y +0,2 °C), «Exportar imagen» y pantalla dividida (el segundo mapa
  abre el modo complementario: nuestro ↔ AROME, error nuestro ↔ de AROME, niebla prevista ↔ observada;
  `?mos=día,modo`), también en la imagen de la comparativa.
- Página: modos «Niebla prevista (%)» y «Niebla observada (satélite)»; el resumen añade la verificación
  de la niebla, la tarde de las próximas noches, los ajustes por tipo de noche y el modelo de niebla.

### AROME-Aragón = filtro de Kalman (desde el 14-12-2026)

Desde el 14-12-2026 la web enseña solo este modelo como «Nuestro modelo» (antes «modelo nuevo en pruebas»); el
anterior (`mos.py`) sigue corriendo por debajo porque de él salen el archivo de AROME, las medidas, la niebla y el
satélite, pero ya no se muestra. En `js/mos.js`, `field("DÍA")` lee `mos-kf/fc/DÍA.png`; AROME (`DÍA_arome`), niebla
y satélite siguen en la rama `mos`. El resumen compara con AROME tal cual y a 250 m en las mismas estaciones, solo
con previsiones hechas la víspera (`late` fuera del total); `verify` guarda también AROME tal cual (`arome`).

### Modelo nuevo EN PRUEBAS, en paralelo (diciembre de 2026, historia)

`scraper/aragonwx/mos_kf.py` (+ `mos_kf_models.py`), workflow `mos-kf.yml`, rama `mos-kf`. No toca el modelo de
producción: lee la rama `mos` y publica aparte. En la web (modo edición), «AROME-Aragón» → «Modelo nuevo (en pruebas)»
y «Diferencia (nuevo − actual)»; el «Resumen» añade la comparación día a día en las mismas estaciones.

- **Qué es**: filtro de Kalman espacio-temporal sobre (medida − AROME a 250 m). Columnas de la noche y del relieve de
  `mos.py`, campos de AROME 0,025° y la mínima de ICON-EU, UKMO, IFS, AIFS, ARPEGE, DMI, KNMI y AROME HD 12Z/15Z
  (pasadas de la víspera, S3 abierto de Open-Meteo); sesgo persistente de cada lugar y error de los últimos días como
  campos espaciales (distancia, altitud y posición en el relieve). En el mapa, cada píxel es un punto que nunca se mide.
- **De dónde sale**: estudio de diciembre de 2026 (variante «kf_mod»). En 26 días reservados (16-11 a 11-12), con las
  estaciones del mapa escondidas: EAM 1,22 °C frente a 1,39 de v4 y 1,51 de AROME; en las estaciones, 1,02.
  Constantes congeladas en `assets/mos_kf.json` (`scripts/mos_kf_seed.py`). Comprobado: las columnas y el filtro de
  producción reproducen exactamente los del laboratorio.
- **Cada día**: archiva las columnas de las estaciones medidas (`days/D.npz`, desde el 12-9-2026), rehace el filtro con
  todo el archivo, y publica `fc/D.png` (mismo código que `mos.py`), `fc/D_st.json` y `summary.json` (verificación
  frente al mapa de producción y AROME; `late`: previsión hecha ya empezado el día, fuera de la comparación).
- **A la misma hora que el de producción**: `update-arome` lo lanza tras cada MOS de la tarde (19-23 h) y de la
  mañana. La de mañana se emite con la misma pasada de AROME que el de producción (`fc_info.run`) y, una vez hecha
  con ella, no se rehace: en cuanto producción pasa a la de 15Z (~21:45-22:45) salen los dos con los mismos datos y
  quedan congelados.
- **Sin probar todavía**: cumbres (pocas estaciones por encima de 2000 m; allí el nuevo calienta respecto a AROME, como
  piden esas pocas), nieblas persistentes, pleno invierno y verano.
