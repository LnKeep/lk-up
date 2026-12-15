---
title: Personas
video:
---
Todas las personas de la organización y su rol en cada sitio. La abren gerentes y administradores;
solo un administrador añade, cambia o elimina personas.

## Qué puede hacer

- Busque a una persona por nombre o correo con **Buscar** y filtre la lista por **Rol** o
  **Sitio**.
- Vea los roles de cada persona por sitio, sus **Horas por semana** (un número en gris es el valor
  predeterminado de la organización) y si está **Activo** o **Eliminada**.
- Como administrador, use **Añadir persona** con nombre, correo opcional, rol y sitio, o agregue
  muchas a la vez con **Importar CSV**.
- Abra una persona para ver su perfil, sitios y roles; un administrador también gestiona ahí su
  contraseña, PIN, invitaciones y dispositivos.
- Marque **Mostrar eliminadas** para ver a las personas que se eliminaron.

## Cuando se elimina a una persona o pierde su último sitio

- **Eliminar persona** cierra su sesión en todos sus dispositivos a la vez —también en uno que usted
  haya revocado— y detiene sus tokens de API para siempre; sus invitaciones sin usar, y las
  invitaciones sin usar que creó para otras personas, se borran (y una invitación que creó sigue
  rechazada aunque una copia de seguridad la traiga de vuelta). Cada dispositivo borra su copia de
  los datos de la planta la próxima vez que llegue al servidor. Los cambios que un dispositivo aún
  no había enviado se pierden, y restaurar una copia de seguridad más tarde no los recupera: el
  cuadro de diálogo enumera los dispositivos que tienen cambios así (la cifra es "hasta": cuenta
  toda la cola del dispositivo). Las órdenes de trabajo, los comentarios y el historial se
  conservan. Una persona eliminada no se puede volver a añadir.
- Lo que la persona creó para otros sigue funcionando, por eso el cuadro de diálogo lo enumera: los
  tokens de API que creó (se revocan con la eliminación salvo que desmarque la casilla), los
  webhooks que configuró (revíselos en **Configuración → Webhooks**) y los enlaces de contratista
  que emitió (valen hasta que caduquen). El cuadro de diálogo también dice cuántas invitaciones sin
  usar que la persona hizo para otros dejan de funcionar: haga nuevas después de la eliminación. Si
  uno de sus dispositivos es la app de Mac del propio servidor, abra la app de Mac después de la
  eliminación y conéctela de nuevo, o sus copias de seguridad automáticas se detendrán. Los tokens
  se revocan antes de escribir la eliminación: si el servidor la rechaza después (por ejemplo,
  porque mientras tanto dejó de ser administrador), los tokens revocados siguen revocados y la
  persona sigue ahí.
- Una persona a la que se le quita su **último sitio** sigue con la sesión abierta pero no ve nada:
  su dispositivo muestra "Sin acceso a ningún sitio" y conserva solo su propio nombre, no recibe
  avisos por correo, Telegram ni la campana y no se le muestran fotos. Si se le añade de nuevo a un
  sitio, incluso al mismo, todo vuelve tras su próxima sincronización. Nadie puede eliminarse a sí
  mismo, quitarse su último sitio ni bajar su propio rol, tampoco borrando la pertenencia que tiene
  su rol más alto cuando solo queda una más baja; otro administrador sí. Un cambio que el servidor
  rechaza por una de estas reglas lo explica en **Necesita atención**. La pertenencia a un
  sitio conserva su persona y su sitio: para mover a alguien, quítelo del sitio y añádalo al otro.

**Consejo:** un gerente ve a las personas de sus propios sitios y puede fijar sus horas por semana;
todo lo demás lo cambia un administrador.
