# Cortés · semáforo diario del oro

Web app (PWA) para Android que lee las velas del oro (instrumento GOLD) desde la API pública de eToro. Una vez al día, al cierre de las 22:00 UTC, **8 indicadores de tendencia votan** COMPRA, VENTA o FUERA. Además avisa cuando es probable un **movimiento fuerte** en las próximas horas.

> No es asesoramiento financiero. La app solo avisa y anota en papel; nunca opera.

## Semáforo diario (desde el 26 dic 2026)

Sale del estudio de la carpeta del proyecto `indicadores-oro-5y/` (59 reglas diarias; se eligió con 2022-24 y se comprobó con 2025-26 y con 2012-17). Ninguna regla sola pasó todas las pruebas; el voto de estas 8, sí en los años recientes:

| Indicador | Peso |
|---|---|
| Cambio de mes (del 26 al 3; solo compra) | 0,4675 |
| Precio frente a la nube de Ichimoku | 0,415 |
| Ruptura del canal de Keltner (EMA 20 ± 2 ATR, se mantiene) | 0,4075 |
| Ruptura de 55 días (se mantiene) | 0,405 |
| Sube en 5 días | 0,3625 |
| Precio sobre su EMA de 100 días | 0,36 |
| Precio sobre su EMA de 10 días | 0,3375 |
| EMA 20 sobre EMA 100 | 0,325 |

- Voto = suma de (+1, −1 o 0) × peso / suma de pesos. **COMPRA** por encima de +0,5, **VENTA** por debajo de −0,5; si no, **FUERA**.
- **Veto**: FUERA si la volatilidad (ATR de 14 días / precio) está en el 10 % más alto de los últimos 250 días.
- La posición se decide al cierre y se mantiene hasta el cierre siguiente: las operaciones duran días o semanas.
- Resultado del estudio tras costes (0,75 $ de diferencial y 6,6 % al año de comisión nocturna), sin apalancamiento: +5 %, +5 %, +15 % en 2022-24; **+31 % en 2025** y **+20 % en 2026** (hasta el 11 dic); **−24 % en total en 2012-17**, cuando el oro no tuvo tendencias largas. Para un límite de caída del 10 %: como mucho la mitad del saldo sin apalancamiento, o un 2,5 % a x20.
- **Velas diarias como en el estudio**: día de 22:00 a 22:00 UTC, sin fines de semana. Las de eToro (`OneDay`) van de 00:00 a 00:00 e incluyen sábados y domingos, así que no se usan: el Worker hace las diarias con las velas de 1 h que ya guarda (`h1`), quita los festivos en que eToro da velas casi planas (rango < 15 % del ATR; el estudio no los tenía) y las guarda en KV (`d1`, hasta 1.500 días). La primera vez arranca con `seed-1d.js`, las mismas velas diarias del estudio (nov 2021 – 11 dic 2026), porque el veto necesita un año y las medias de 100 días más.
- Un día está cerrado cuando llega su vela de 1 h de las 21:00 UTC o, si no la hay, a las 22:30 UTC. Entonces se vota, se actualiza el papel y, si cambia la posición, avisa por ntfy con los 8 votos.
- **Prueba en papel** (3 meses, desde cero): entra y sale al cierre diario, con 0,75 $ de diferencial por operación y 0,025 % del precio por noche abierta. `GET /api/semaforo` devuelve el último cálculo y el papel; `GET /api/days`, el histórico diario.
- Toda la lógica está en `public/semaforo.js`, sin red. Se comprobó que da exactamente las mismas posiciones que el estudio en Python los 1.321 días de 2021-26 y los 1.547 de 2012-17, y que con las velas de 1 h de eToro da las mismas que con las de Dukascopy los 19 días en que se solapan.

## Aviso de movimiento fuerte (velas de 1 h)

Calcula cada hora la probabilidad de que el oro se aleje más de un 0,8 % en las 6 h siguientes, con pesos fijos sobre ocho medidas (volatilidad, actividad típica de la hora, noticias NFP y Fed, rango de la última vela, NR7 y anchura de Bollinger; estudio en `impulso-oro/cero/`). En *Movimiento probable* (el 20 % de horas más altas de las semanas anteriores) avisa por ntfy, como mucho 2 veces al día. No dice hacia dónde. También avisa la víspera de NFP o Fed. Lógica en `public/sistema.js`; usa las 2.000 últimas velas de 1 h (KV `h1`, arranque con `seed-1h.js`) sin las de fin de semana.

## Lo que se retiró el 26 dic 2026

- Las señales de COMPRA/VENTA de 1 h (sistema en dos pasos, salida a las 6 h). Su prueba en papel (13 nov – 26 dic) se guarda como archivo en `GET /api/sistema` y en la app; solo se cierra la que siguiera abierta.
- Los avisos de la pirámide y el silencio de las señales mientras había una abierta. La tarjeta *Mis posiciones* sigue mostrando la pirámide y su TP común.

## Claves de eToro

eToro → Ajustes → Trading → API Key Management → Create New Key. Elige entorno **Real** (o Demo) y permiso **Read** (solo lectura). Obtendrás una *Public API Key* y una *User Key*.

## Mis posiciones de eToro

La tarjeta **Mis posiciones en eToro** muestra tus posiciones abiertas (con el resultado sin realizar, SL y TP) y las que cerraste en los últimos 30 días. El Worker las lee con las mismas claves (`GET /api/v1/trading/info/real/pnl` y `/api/v1/trading/info/trade/history`) y las sirve en `GET /api/portfolio?days=30`, que pide la cabecera `x-admin-pin` porque son datos privados. En la app basta con escribir el PIN en Ajustes.

- La clave debe ser de entorno **Real** y permiso **Read**. Si tu clave es de la cuenta demo, añade la variable `ETORO_ACCOUNT = "demo"`.
- Es solo lectura: la app no puede abrir, cerrar ni modificar posiciones.

## Tus operaciones de oro frente a Cortés

La tarjeta compara cada operación de oro (abierta o cerrada en los últimos 30 días) con la recomendación de la app al abrirla y al cerrarla, y las agrupa en *a favor*, *en contra*, *con la app en ESPERAR* o *sin datos*. Para cada grupo da el número de operaciones, el porcentaje de ganadoras y el resultado total y medio, y propone mejoras (evitar ir contra la señal, no entrar en ESPERAR, no entrar con la tendencia avanzada, cortar antes las pérdidas…). El botón *Copiar resumen* copia los datos en texto para analizarlos con más calma.

- Desde este cambio el Worker guarda cada cambio de recomendación en KV (`recLog`, `GET /api/recs`), con la hora y el precio. Para operaciones anteriores al registro, la recomendación se recalcula con las velas de 1 min guardadas (hasta 30 días) y los ajustes actuales, y se marca como *recalculada*.
- **Pirámides**: las posiciones del mismo lado que se abren mientras otra del grupo sigue abierta cuentan como una sola operación. Para cada una: escalones, margen máximo, peor pérdida latente (estimada con los mínimos o máximos de las velas de 15 min), duración y resultado. Las sugerencias comparan la peor pérdida latente con la ganancia media, avisan de pirámides largas o con escalones muy seguidos y de las que empezaron con Cortés en contra.
- El análisis se hace en el navegador (`public/review.js`).

## Publicarla desde el móvil (Cloudflare + GitHub, gratis)

1. Sube este proyecto a un repositorio de GitHub.
2. Cloudflare → Workers & Pages → Create → Import a repository → elige el repositorio → Deploy.
3. En el Worker → Settings → Variables and Secrets añade como *Secret* `ETORO_API_KEY`, `ETORO_USER_KEY`, `NTFY_TOPIC` (el nombre de tu canal de ntfy) y `ADMIN_PIN` (un PIN para cambiar los ajustes desde la app).
4. Abre `https://senales-oro.<tu-subdominio>.workers.dev` en Chrome → ⋮ → Añadir a pantalla de inicio.

## Publicarla desde un ordenador

El Worker sirve la app y hace de intermediario con eToro, así las claves quedan en el servidor y se evita el bloqueo CORS del navegador. El proxy `/etoro/*` solo reenvía lecturas de `/api/v1/market-data/`; la cartera solo se lee en `/api/portfolio`, con PIN, y nunca se envían órdenes.

```bash
cd oro-app
npx wrangler login
npx wrangler secret put ETORO_API_KEY   # pega la Public API Key
npx wrangler secret put ETORO_USER_KEY  # pega la User Key
npx wrangler deploy
```

## Histórico de 1 min

Cada 15 min el servidor guarda las velas de 1 min en KV (una clave por día, 30 días). `GET /api/history?days=N` las devuelve. Las usa la tarjeta que compara tus operaciones con Cortés.

## Avisos por ntfy

El cron de Cloudflare va cada 15 min (`*/15 * * * *`). El Worker guarda las velas de 1 min y, en la primera media hora tras el cierre de cada vela de 1 h, calcula el aviso de movimiento con las últimas 2.000 velas de 1 h y, tras el cierre diario, el semáforo. Avisa por ntfy de esto:

- **"Semáforo en COMPRA / VENTA"** o **"Semáforo FUERA, cierra el oro"** cuando cambia la posición, con el precio, el voto de cada indicador y el resultado en papel de la que se cierra.
- **"Atento: movimiento probable"** al pasar a ese nivel, como mucho 2 al día.
- **Víspera de noticia**: menos de 24 h antes de un NFP o de una decisión de la Fed.

**Si ntfy rechaza un aviso** (por ejemplo, 429 por cupo diario agotado), el cálculo y la prueba en papel se guardan igual y el aviso queda en cola (`ntfyQueue`, visible en `GET /api/status` y en Ajustes). Se reintenta en cada comprobación mientras siga vigente: el del semáforo hasta 7 días o hasta que el semáforo vuelva a cambiar, el de movimiento probable 2 h y el de noticia hasta la noticia. En ntfy.sh sin cuenta, el cupo diario se cuenta por dirección IP, y Cloudflare comparte sus IP con muchos otros Workers, así que se agota por culpa de otros. Para evitarlo, crea una cuenta gratuita en ntfy.sh, genera un token de acceso y guárdalo en Cloudflare como secreto `NTFY_TOKEN`.

Con el mercado cerrado no avisa. Funciona con el móvil apagado. En el móvil, instala la app ntfy y suscríbete al mismo tema. En ntfy.sh cualquiera que adivine el nombre del tema puede leerlo, así que elige uno difícil de adivinar.

**Si no llegan los avisos**: abre Ajustes (⚙︎) en la app. La sección *Avisos por ntfy* muestra si el servidor tiene el tema configurado, cuándo fue la última comprobación automática y si el último envío funcionó o qué respondió ntfy. El botón *Enviar aviso de prueba* (pide el PIN) manda un aviso al momento y lanza la comprobación. Lo mismo en `GET /api/status` y `POST /api/ntfy-test?run=1` (cabecera `x-admin-pin`). `NTFY_TOPIC` puede ser solo el nombre del tema o la dirección completa (`https://ntfy.sh/tu-tema`). Si ntfy falla, el cambio de estado no se da por avisado y se reintenta en la siguiente comprobación.

La pirámide ya no manda avisos ni silencia otros. Las variables `PYR_*` de `wrangler.toml` solo se usan para el TP común que muestra la tarjeta *Mis posiciones*.

Opcional: `NTFY_SERVER` (en `[vars]`, por defecto https://ntfy.sh), el secreto `NTFY_TOKEN` si tu servidor pide autenticación, `APP_URL` para abrir la app al tocar el aviso.

Abre en Chrome de Android la URL `https://senales-oro.<tu-cuenta>.workers.dev` → menú ⋮ → **Añadir a pantalla de inicio**.

## Sin servidor

También funciona como web estática (GitHub Pages, Netlify…) con las claves escritas en Ajustes del móvil, pero eToro puede bloquear las llamadas directas desde el navegador (CORS). En ese caso usa el Worker.

## Archivos

- `public/` la app: `index.html`, `app.js` (interfaz), `sistema.js` (los tres pasos, el papel y el calendario, sin red), `data.js` (eToro y Binance), `review.js` e `indicators.js` (comparación con tus operaciones; `indicators.js` solo recalcula la recomendación antigua para operaciones anteriores al registro), `sw.js`, `manifest.webmanifest`, iconos, `lwc.js` (TradingView Lightweight Charts 4.2.0, Apache-2.0).
- `public/pyramid.js` lógica de la pirámide (estado, TP y avisos, sin red).
- `seed-1h.js` velas de 1 h antiguas para arrancar el histórico largo (solo se usan hasta que KV tiene el suyo).
- `worker.js`, `wrangler.toml` intermediario, avisos ntfy programados y despliegue en Cloudflare.
