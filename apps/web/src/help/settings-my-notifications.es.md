---
title: Mis notificaciones
video:
---
Su propia elección de qué le llega también por Telegram o por correo, y su propio enlace de
calendario. Las notificaciones siempre aparecen en la aplicación; todos pueden usar esta página.

## Qué puede hacer

- En la sección **En esta pantalla**, active o desactive **Avisos en la aplicación** y **Sonido y vibración** (vea
  más abajo).
- En **Cómo se llega a este dispositivo**, vea si una notificación encuentra este teléfono o navegador con
  la aplicación cerrada, y qué redes de **Wi-Fi de la planta** nombra su sitio (vea más abajo).
- Pulse **Conectar Telegram**, luego **Abrir Telegram** en su teléfono (o escanee el código QR) y
  toque Iniciar; la página muestra **Vinculado** cuando el chat queda conectado.
- Telegram solo se conecta desde un **chat privado** con el bot, porque las notificaciones son personales.
  Si abre el enlace en un grupo, el bot le pide abrir un chat privado y el enlace sigue vigente. Un vínculo
  hecho antes desde un grupo muestra **Hay que volver a conectar** y no envía nada; pulse **Conectar
  Telegram** y toque Iniciar en un chat privado.
- En **Qué más me llega**, marque los tipos de notificación que quiere por **Telegram** y por
  **Correo**.
- Vea a qué dirección van los correos; las casillas de **Correo** quedan en gris hasta que un
  administrador configure un servidor de correo y su persona tenga una dirección de correo.
- Use **Desconectar Telegram** para dejar de recibir mensajes.
- Pulse **Abrir notificaciones** para ver las de la aplicación.
- Con Telegram vinculado, también puede **escribirle al bot** (vea más abajo).
- En **Enlace de calendario**, pulse **Crear enlace de calendario** y copie la dirección en su
  aplicación de calendario («suscribirse a un calendario», desde una URL).

## En esta pantalla

Con la aplicación abierta, una notificación nueva aparece al instante como un **aviso** en la parte
superior de la pantalla. Tóquelo para abrir la orden de trabajo o la solicitud; desaparece solo tras unos
segundos, con su ✕ o deslizándolo.

- **Avisos en la aplicación** desactiva los avisos. La notificación sigue contando en la campana y está
  en la lista.
- **Sonido y vibración** desactiva el breve timbre y la vibración en un teléfono. En un iPhone, el
  interruptor de timbre/silencio del teléfono silencia el timbre; la vibración se mantiene.
- Los dos interruptores son **solo de esta pantalla**: otro teléfono, otra computadora o una estación
  conserva los suyos, y ambos empiezan activados. No cambian lo que le llega por Telegram o por correo.
- Un navegador web reproduce el timbre solo después de que usted haya tocado o pulsado una tecla una vez
  en la página; hasta entonces el aviso es silencioso.

## Cómo se llega a este dispositivo

Una línea dice cómo llega una notificación a **este** teléfono o navegador:

- **Teléfono: push local en …** el teléfono está conectado al servidor en el Wi-Fi de la planta (las
  redes nombradas en **Wi-Fi de la planta**), así que las notificaciones llegan incluso sin internet.
  **Teléfono: push por internet**: llegan al teléfono por internet cuando la aplicación está cerrada.
- **Teléfono: solo en la aplicación**: la aplicación está abierta y las notificaciones aparecen como
  avisos; con la aplicación cerrada, esperan a la siguiente sincronización. **Teléfono: ninguno**: nada
  conecta ahora este teléfono con el servidor.
- **En este navegador mientras está abierto**: la página muestra avisos mientras está abierta y al frente.
  **Este navegador: sin conexión**: no lo hace, por ejemplo porque la página está oculta, el servidor es más
  antiguo o todavía se está conectando.

En un iPhone, una segunda línea dice qué hace la conexión en el Wi-Fi de la planta (vea más abajo):

- **Push local: esperando el Wi-Fi de la planta**: el teléfono está configurado y se conecta en cuanto se une
  a una de las redes de **Wi-Fi de la planta**; lejos de ellas espera.
- **Push local: no disponible en esta versión**: esta versión de la aplicación todavía no tiene permiso de
  Apple para mantener esa conexión con la aplicación cerrada. Lo demás no se ve afectado.

Debajo de estas, **Push por internet** dice qué es el relé de push (vea Configuración → Notificaciones) para
este dispositivo:

- **Push por internet: no configurado**: la planta no tiene relé de push, así que una notificación llega
  a este dispositivo solo en el Wi-Fi de la planta y en la aplicación.
- **Push por internet: registrado en este dispositivo**: el relé funciona y tiene este teléfono; lejos de
  la planta, una notificación le llega por el relé. La línea de arriba dice entonces **Teléfono: push por
  internet**.
- **Push por internet: este dispositivo no está registrado**: el relé funciona, pero este dispositivo no
  se ha registrado en él. Un navegador web nunca se registra; los teléfonos sí.
- **Push por internet: no funciona**: el relé rechaza la clave del servidor. Un administrador puede
  arreglarlo en Configuración → Notificaciones.
- **Push por internet: no disponible en esta versión**: en un iPhone, esta versión de la aplicación todavía
  no tiene permiso de Apple para recibir notificaciones push, así que no puede registrarse en el relé,
  aunque la planta lo haya configurado. Lo demás no se ve afectado; una versión posterior de la aplicación
  lo traerá.

Un gerente y un administrador leen además **Relé de push: configurado** o **no configurado**; el
administrador recibe el enlace al lugar donde se configura.

En un teléfono **Android**, el servicio del teléfono (vea más abajo) mantiene la conexión, así que la línea
dice **push local** mientras funciona; en un **iPhone** la conexión en el Wi-Fi de la planta hace lo mismo
(vea más abajo). Cuando llega un push con la aplicación abierta, lo ve también como notificación; tóquela
para abrir la orden de trabajo o la solicitud. En **Wi-Fi de la planta** ve las redes que un administrador
nombró para sus sitios en Configuración → Organización → Sitios; las líneas se actualizan solas cada pocos
segundos.

## Notificaciones en un teléfono Android con la aplicación cerrada

En un teléfono Android, LineKeeper Up mantiene en marcha un pequeño servicio que conserva una conexión con
el servidor de su planta, de modo que una orden de trabajo o un mensaje nuevos llegan al teléfono en pocos
segundos aunque la aplicación esté cerrada o la pantalla bloqueada.

- Empieza después de iniciar sesión y permitir las notificaciones, y muestra una notificación discreta en
  el panel de notificaciones, **LK Up conectado a** el nombre de su planta (Android lo exige). Dice
  **reconectando** mientras no se puede llegar al servidor.
- Mientras la aplicación está abierta al frente, la aplicación muestra el aviso y el servicio calla: recibe
  un solo aviso, no dos. Toque una notificación para abrir esa orden de trabajo o solicitud.
- Android puede detener aplicaciones para ahorrar batería. La primera vez, LineKeeper Up pide permiso para
  ejecutarse en segundo plano: responda **Permitir**. En teléfonos Xiaomi, Huawei, OPPO y Samsung,
  configure además LineKeeper Up como "Inicio automático" o "Sin restricciones" en los ajustes de batería
  o de aplicaciones del teléfono.
- Funciona en cualquier red desde la que el teléfono llegue al servidor: el Wi-Fi de la planta o una VPN.
  Lejos de la planta espera y vuelve a intentarlo solo.
- Cerrar sesión lo detiene. Un teléfono que no se abrió en 30 días queda sin sesión por decisión del
  servidor y el servicio se detiene hasta que abra la aplicación e inicie sesión.
- Si la línea dice **solo en la aplicación** en su teléfono Android, abra la aplicación una vez y compruebe
  que las notificaciones estén permitidas para LineKeeper Up en los ajustes del teléfono.

## Notificaciones en un iPhone con la aplicación cerrada

En un iPhone, LineKeeper Up le llega con la aplicación cerrada de dos maneras.

- **En el Wi-Fi de la planta:** cuando el teléfono se une a una red Wi-Fi que un administrador nombró para su
  sitio (Configuración → Organización → Sitios), mantiene una conexión con el servidor de su planta, incluso
  con la aplicación cerrada o el teléfono bloqueado y sin internet, y una orden de trabajo o un mensaje nuevos
  llegan en pocos segundos. La línea dice **Teléfono: push local en …**. Lejos de esas redes la conexión
  espera y vuelve a empezar sola cuando el teléfono regresa.
- **En otro lugar:** las notificaciones llegan por el servicio push de Apple, cuando la planta ha configurado
  el relé de push (Configuración → Notificaciones) y Apple permite a esta versión de la aplicación
  recibirlas; la línea dice entonces **Teléfono: push por internet**.
- Mientras la aplicación está abierta al frente, la aplicación muestra el aviso y la conexión calla: recibe
  un solo aviso, no dos. Toque una notificación para abrir esa orden de trabajo o solicitud.
- Empieza después de iniciar sesión y permitir las notificaciones. Cerrar sesión la detiene y la quita del
  teléfono.
- **No disponible en esta versión** significa que Apple todavía no permite a esta versión de la aplicación
  hacerlo (**Push local** para el Wi-Fi de la planta, **Push por internet** para el servicio de Apple). Lo
  demás no se ve afectado: las notificaciones siguen apareciendo en la aplicación, y por Telegram o correo
  como usted eligió.

## Recordatorios en el teléfono

En la aplicación del iPhone, el teléfono también programa recordatorios del trabajo del que usted es
responsable, para que suenen incluso en modo avión o sin conexión con el servidor. Por cada orden de
trabajo asignada a usted (o a su equipo, sin nadie nombrado todavía) y por cada fecha de mantenimiento
preventivo de un programa asignado a usted, el teléfono suena a las **8:00 del día de vencimiento**, hora
de la planta, con el título y la máquina; un vencimiento que tiene hora también suena **una hora antes**.
Toque uno para abrir la orden de trabajo o el programa.

- Los recordatorios se vuelven a hacer cada vez que la aplicación se sincroniza y al abrirla: el trabajo
  terminado, dado a otra persona o movido pierde su recordatorio anterior y otro nuevo ocupa su lugar. Solo
  se programan los próximos 14 días (los 60 recordatorios más cercanos), así que un teléfono que pasa más
  de dos semanas sin conexión queda en silencio hasta que la aplicación se sincronice de nuevo.
- No se programa un recordatorio para una hora que ya pasó. El trabajo atrasado lo avisa el servidor a las
  7:00 cuando el teléfono está en línea.
- Permita las notificaciones de LineKeeper Up cuando el teléfono lo pregunte; sin ese permiso no se
  programa nada. Con **Sonido y vibración** desactivado (vea arriba), los recordatorios llegan sin sonido.
  El cambio de ese interruptor se aplica en la siguiente sincronización.
- Si cierra sesión, o si otra persona inicia sesión en el teléfono, sus recordatorios se retiran. Una
  tablet de estación no programa ninguno.

## Escribirle al bot

En el chat de Telegram que vinculó, el bot también escucha. Hace lo que usted pide como usted, con su
propio rol y sus plantas, y responde en su idioma.

- **Avisar de un problema:** envíe el código de una máquina con unas palabras y, si quiere, una foto, por
  ejemplo `A-0042 la banda patina`. El bot responde con el número de la solicitud y un enlace.
- **Comentar:** responda a una notificación de una orden de trabajo (o de una solicitud) con su texto o
  una foto.
- **Terminar su orden de trabajo:** responda `listo` o ✅ a la notificación de una orden asignada a usted.
- **Sin máquina en el mensaje:** el bot pregunta de qué máquina se trata y muestra sus últimas máquinas
  como botones; también puede enviar el código.
- El bot rechaza lo que su rol no permite, una máquina que usted no ve y las fotos demasiado grandes o
  que no son imágenes. Los chats de grupo se ignoran. Envíe `/help` para ver esta lista en el chat.

## Enlace de calendario

Su aplicación de calendario muestra entonces, como eventos de todo el día de los próximos 90 días,
las órdenes de trabajo que se le asignaron y siguen abiertas, y su mantenimiento preventivo
planificado. El trabajo terminado desaparece en la siguiente actualización; una fecha de
mantenimiento planificado se convierte en su orden de trabajo sin aparecer dos veces. El calendario
muestra solo títulos, la máquina, la prioridad y el estado, nunca costos ni notas.

- La dirección se muestra **una sola vez**. Después la página solo indica que el enlace está
  activo, desde cuándo y cuándo lo leyó un calendario por última vez. **Crear un enlace nuevo**
  da una dirección nueva y detiene la anterior; **Desactivar el enlace** lo termina. Hágalo si la
  dirección se compartió por error.
- Quien tenga la dirección puede leer su lista; trátela como una contraseña.
- Su aplicación de calendario debe poder llegar al servidor. Una aplicación en su propio teléfono o
  computadora (como Apple Calendar o Thunderbird) lo lee por la red de la planta; un calendario web
  que lee desde internet, como Google Calendar, no puede llegar a una dirección de la red de la
  planta. Un teléfono debe confiar en el certificado del servidor, igual que la aplicación.
- Las aplicaciones de calendario se actualizan solas, a veces solo cada pocas horas.

**Consejo:** el enlace de Telegram funciona una sola vez y solo por poco tiempo; si vence, pulse
**Conectar Telegram** otra vez.
