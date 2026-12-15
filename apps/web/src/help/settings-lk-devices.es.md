---
title: Dispositivos LineKeeper
video:
---
Los dispositivos LineKeeper On conectados a las máquinas y los enlaces que los conectan. Para
administradores.

## Qué puede hacer

- Lea la lista: el nombre de cada enlace, la **Máquina**, el **Dispositivo** (su nombre y su software
  una vez conectado), su **Último contacto** y su **Estado**: **Esperando al dispositivo** (el enlace
  está hecho y ningún dispositivo lo ha usado aún), **Conectado** o **Revocado**.
- Pulse **Revocar** para cortar un dispositivo al instante: su próxima llamada se rechaza y deja de
  enviar. Para volver a usarlo, conéctelo otra vez desde la página de la máquina.
- Los enlaces se crean en la página de la propia máquina, con **Conectar dispositivo…**
  (administradores). Una máquina tiene un solo dispositivo a la vez.

## Qué envía un dispositivo conectado

- **Paros.** Un paro que el dispositivo ve aparece en la página de la máquina desde el minuto en que
  empezó, marcado **Desde el dispositivo**, y termina solo cuando la máquina vuelve a marchar. La
  alarma que detuvo la máquina se agrega a la nota del paro como una línea **Alarm** con su código y
  su texto. Un paro que alguien inició a mano en los últimos 15 minutos se toma, no se duplica.
- **Call maintenance.** Cuando alguien lo pulsa en el panel del dispositivo, aparece en la máquina
  una solicitud **Help requested: …**, **Crítica** y ligada al paro cuando la máquina está parada.
  Pulsar otra vez en el mismo paro o en 15 minutos agrega un comentario, no una segunda solicitud.
- **Hallazgos.** Una falla que el dispositivo sigue encontrando (un paso que nunca llega, una señal
  que nunca cambia) abre una solicitud **Device finding: …**, alta para un hallazgo crítico, media
  para una advertencia. Hay una solicitud abierta por hallazgo: cuando el dispositivo deja de verlo,
  o lo vuelve a ver, comenta en la misma solicitud, y cerrarla le toca a usted. Un hallazgo nunca
  crea una orden de trabajo.
- **Horas de marcha y ciclos.** Llegan como medidores de la máquina, **Run hours (LineKeeper)** y
  **Cycles (LineKeeper)**. Un plan de MP por medidor sobre ellos crea sus órdenes de trabajo solo.
- **Archivos.** El programa del PLC y el proyecto de la HMI aparecen en los Documentos de la máquina
  como **PLC program (LineKeeper)** y **HMI project (LineKeeper)**; una revisión nueva llega solo
  cuando el archivo cambia.
- **Lo que vio.** Un dispositivo con software más nuevo también llena **Lo que vio la máquina** bajo
  un paro, el **Mapa de la máquina**, la **Preparación para la recuperación** y **En el plano** en
  Repuestos y lista de materiales (solo en línea).

## Qué lee un dispositivo conectado

Un dispositivo con software más nuevo también lee aquí el historial de esta máquina, para que el
mecánico lo vea en la página **Equipment** del dispositivo: las órdenes de trabajo abiertas, las
reparaciones de los últimos tres años con su causa y lo que se hizo, el mantenimiento planificado con
su próxima fecha, los repuestos usados y los componentes montados o retirados, también de los
subactivos de la máquina. Al dispositivo no van nombres de personas ni costos, y no cambia nada aquí.
Cuando un repuesto usado aquí tiene el mismo número de fabricante que un repuesto del plano de la
máquina, el dispositivo muestra **Last replaced …** junto a ese repuesto. El dispositivo pregunta cada
15 minutos y guarda la última respuesta para cuando no puede alcanzar este servidor.

## Conectar un dispositivo

1. En el dispositivo (su pantalla está en inglés), abra Settings, **LineKeeper Up**, **Connect with
   the LK Up app**. Muestra un QR que sirve una sola vez, durante diez minutos.
2. En la app de LineKeeper Up del teléfono, abra la máquina, pulse **Conectar dispositivo…**,
   **Crear el enlace** y luego **Escanear el QR del dispositivo**.
3. Pulse **Abrir la página del dispositivo**. El navegador del teléfono abre la página del propio
   dispositivo, que nombra este servidor y la máquina; pulse **Connect** allí. El dispositivo
   indica entonces que está conectado y el estado aquí pasa a **Conectado**.

Sin la app del teléfono, o cuando el QR no se puede leer, pulse **Copiar el enlace** y péguelo en el
dispositivo (Settings, LineKeeper Up, Paste the link).

**Consejo:** el enlace contiene una clave que se muestra una sola vez, en esa ventana. Si la cerró
antes de conectar el dispositivo, revoque el enlace y cree otro. El teléfono debe estar en la misma
red que el dispositivo para abrir su página. LK Up nunca envía órdenes a un dispositivo: el
dispositivo envía, y lee el estado de las solicitudes que creó y el historial de la máquina.
