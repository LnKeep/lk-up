---
title: Configuración de notificaciones
video:
---
Los canales por los que el servidor envía notificaciones, además de la propia aplicación. Para
administradores.

## Qué puede hacer

- Configure un **Bot de Telegram**: créelo con @BotFather en Telegram, pegue su token en **Token
  del bot** y pulse **Activar Telegram**. El servidor necesita internet para esto.
- Use **Reemplazar** para cambiar el token o **Desactivar Telegram**; los chats que vincularon las
  personas vuelven a funcionar con el siguiente bot.
- Configure **Correo (SMTP)** con el servidor de correo de su planta (host, puerto, seguridad,
  usuario, contraseña, dirección del remitente) y pulse **Activar el correo**.
- Use **Enviar un mensaje de prueba** a su propio correo para comprobar los ajustes, y vea el
  último envío, el último error y la cola.
- Use **Desactivar el correo** en cualquier momento; las notificaciones en la aplicación no cambian.
- Conecte un **Relé de push**: pegue la dirección del relé en **Dirección del relé** y su clave en
  **Clave del relé**, y pulse **Guardar**. El servidor pregunta al relé si acepta la clave antes de
  guardar nada.
- Pulse **Probar** para volver a preguntar al relé: la respuesta enumera las plataformas de teléfono a
  las que puede enviar, o dice que la clave se rechaza o que no se llega al relé.
- Pulse **Quitar** para olvidar el relé. Los teléfonos que se registraron siguen registrados; reciben
  notificaciones de nuevo cuando se configura un relé.

## El relé de push

Fuera del Wi-Fi de la planta, un teléfono no puede mantener una conexión con su servidor, así que una
notificación esperaría a la siguiente sincronización. Un relé de push cierra esa brecha: cuando un
teléfono no está conectado al servidor, o no confirma una notificación en 10 segundos, el servidor se la
entrega al relé, y el relé la pasa a Apple o Google, que la llevan al teléfono. Un teléfono conectado
recibe la notificación solo del servidor, así que nadie la recibe dos veces.

- **El relé guarda las claves de Apple y Google**, no su servidor. Quien opera el relé le da a su planta
  una **clave** con el aspecto `lkrelay_…`. El servidor la guarda y no vuelve a mostrarla; la página
  muestra solo su **Id de la clave**, la dirección y **cuántos teléfonos están registrados**.
- **Una planta sin relé tiene solo push local**: las notificaciones llegan a los teléfonos en el Wi-Fi de
  la planta y en la aplicación. Nada más en LineKeeper Up depende del relé.
- El texto de una notificación (título y línea) pasa por el relé y por Apple o Google en su camino a un
  teléfono fuera de la planta. Nada más sale de la planta, y el relé no guarda nada.
- Si más tarde el relé rechaza la clave, la insignia dice **No funciona: el relé rechaza la clave** y no
  se envía nada por él; pida una clave nueva a quien opera el relé y **Guárdela**.
- La dirección empieza con `https://`. Configurar y quitar el relé queda en el registro de auditoría
  (Configuración → Seguridad), sin la clave.

**Consejo:** después, cada persona elige qué le llega en
[Mis notificaciones](/settings/my-notifications); una persona sin dirección de correo no recibe
correos.
