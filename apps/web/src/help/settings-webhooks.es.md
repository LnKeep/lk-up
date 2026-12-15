---
title: Webhooks
video:
---
Envíe eventos de LineKeeper Up a su ERP, a Slack o a Microsoft Teams en cuanto ocurren. Para
administradores; los webhooks viven en el servidor, así que esta página funciona con conexión.

## Qué puede hacer

- **Agregar webhook**: un nombre, la dirección a la que enviar, el formato, el sitio (o todos), el
  idioma y los eventos que quiere. El secreto se muestra una sola vez, justo después.
- Vea el estado de cada webhook, su último éxito y cuántos eventos están **en espera**; abra uno para
  leer su registro de envíos.
- **Enviar un evento de prueba** para comprobar la dirección. Responde **Entregado** con el código y
  el tiempo, o **Falló** con el motivo: el código que devolvió la dirección, una conexión rechazada,
  la falta de respuesta a tiempo o un problema de certificado. Nunca muestra lo que respondió la
  dirección.
- **Pausar** un webhook. Los eventos que ocurran mientras tanto se guardan; **Reanudar** los envía
  o, con **Omitirlos**, los olvida.
- **Cambiar secreto** para obtener uno nuevo; el anterior deja de funcionar de inmediato.
- Abra un envío del registro para leer el cuerpo que se envió y pulse **Enviar de nuevo**; **Enviar
  de nuevo los fallidos** lo hace con todos los que fallaron.

## Formatos

- **JSON**: el evento completo, para un script o un ERP. Incluye todos los campos de abajo.
- **Slack**: una línea de texto con un enlace **Abrir** al registro, para un webhook entrante de
  Slack.
- **Microsoft Teams**: la misma línea como tarjeta con un botón **Abrir**, para un webhook de
  Workflows de Teams.

La línea se escribe en el idioma que elija para el webhook, o en el idioma del sitio del evento.

## El evento JSON

Cada solicitud es un evento: `v`, `id` (el mismo en cada intento, para que su receptor ignore una
repetición), `kind` (por ejemplo `work_order.done`), `at` (cuándo ocurrió en el dispositivo),
`epoch` y `seq` (su lugar en el registro del servidor), `site_id`, `entity`, `actor` (la persona,
un contratista de un enlace o el sistema), `record` (el registro como lo tiene el servidor),
`changed` (qué cambió, antes y después), `detail`, `people` (ids y nombres, nada más) y `url` (un
enlace al registro cuando el servidor conoce su dirección). Los teléfonos, correos, listas de
verificación y datos de contacto de quien solicita nunca salen. Un evento de prueba lleva `test`.

## Comprobar la firma

Cada solicitud lleva `X-LKUP-Signature: t=SEGUNDOS,v1=HEX`.

1. Tome el cuerpo exactamente como llegó, antes de analizarlo.
2. Calcule el HMAC-SHA256, en hexadecimal, con el secreto completo (empieza por `whsec_`) como
   clave, del texto `t`, un punto y el cuerpo. En Node: `createHmac("sha256", secret).update(t +
   "." + body).digest("hex")`.
3. Compárelo con `v1` (en Node, `timingSafeEqual`) y rechace una `t` que difiera de su reloj en
   más de cinco minutos.

## Reintentos y pausa

Un envío se da por hecho cuando su dirección responde de 200 a 299. Cualquier otra cosa se reintenta
a los 30 segundos, luego a 1, 2, 4, 8, 16 y 32 minutos y una hora, diez intentos en total (unas tres
horas); después queda como ***Falló***. Una respuesta lenta (más de 10 segundos), una redirección y un
certificado no válido también cuentan como intento fallido. Tras diez eventos fallidos seguidos el
webhook **se pausa solo** y cada administrador recibe un aviso; corrija la dirección y **Reanude**.

El mismo evento puede llegar dos veces (por ejemplo tras un tiempo de espera); el `id` es el mismo,
así que ignore el segundo.

## Después de restaurar una copia de seguridad

Cuando el servidor se restaura desde una copia de seguridad, los webhooks y sus envíos quedan como
los tenía la copia, y esta página indica en qué día se restauró el servidor. Los cambios que los
teléfonos vuelvan a enviar después, como una orden de trabajo marcada como Terminada sin conexión,
no se anuncian a los webhooks. Revise los sistemas que dependen de ellos.

## Direcciones

Una dirección de la red de la planta, como un ERP en `http://192.168.1.20:8080/in`, es válida. La
dirección del propio servidor y las direcciones link-local se rechazan. Los certificados siempre se
verifican: para un servidor con certificado autofirmado use `http://` en una red de confianza.
