---
title: Inicio de sesión único
video:
---
Permita que las personas inicien sesión con su cuenta de la empresa (Microsoft Entra ID, Google
Workspace, Keycloak o Authentik) en lugar de una contraseña. Para administradores. El inicio de
sesión único funciona en un navegador web abierto en la **Dirección de este servidor para iniciar
sesión**; los teléfonos siguen con invitaciones por ahora.

## Qué puede hacer

- Complete **Nombre** (el botón dice "Iniciar sesión con" y el nombre), **URL del emisor**, **ID de
  cliente** y **Secreto de cliente** con los datos de su proveedor, revise **Dirección de este
  servidor para iniciar sesión** y pulse **Guardar**. Dé al proveedor el **URI de redirección** que
  muestra la página (**Copiar**). El secreto de cliente se guarda en el servidor y no se vuelve a
  mostrar: la página solo muestra sus últimos cuatro caracteres, y un cuadro vacío lo conserva.
- Pulse **Probar**: comprueba el emisor, sus claves y la conexión. No puede comprobar el secreto de
  cliente; eso se comprueba en el primer inicio de sesión. Luego pulse **Activar**. Si no se puede
  llegar al emisor, no se activa nada.
- Si el proveedor tiene su propio certificado (un servidor de su red), pegue su autoridad
  certificadora en **Autoridad certificadora**. Sin ella se rechaza la conexión.
- Si la página dice **Esta dirección no está en el certificado del servidor**, añádala en
  Configuración, Servidor, Direcciones, o el navegador avisará cuando las personas vuelvan del
  proveedor.
- **Permitir la app de iPhone** deja que la app de iPhone inicie sesión mediante la hoja del
  sistema (en una versión de la app que la tenga), porque Google y otros proveedores rechazan el
  inicio de sesión dentro de la ventana propia de una app. Registre también en el proveedor la
  segunda dirección que muestra la página, **URI de redirección para la app de iPhone**
  (**Copiar**), junto a la primera. Si está desactivado, la app de iPhone es rechazada al empezar.
- **Dominios de correo permitidos** limita quién puede iniciar sesión. **Volver a iniciar sesión
  después de** es cuánto dura una sesión de inicio de sesión único (7, 30 o 90 días, o **Nunca**:
  se renueva como toda sesión); iniciar sesión otra vez en el proveedor comprueba que la persona
  sigue teniendo cuenta allí.
- **Elección de cuenta** pide al proveedor que muestre el selector de cuenta o la página de
  contraseña cada vez; útil en computadoras compartidas.
- **Exigir a todos menos a los administradores** impide iniciar sesión con contraseña a quien no sea
  administrador; deben usar el proveedor. Los administradores conservan su contraseña, así que un
  administrador que la tenga puede entrar si el proveedor no funciona y desactivar Exigir; los demás
  esperan al proveedor. Solo se activa mientras un administrador tenga contraseña, y la página avisa
  si se borra la última. Las invitaciones, las solicitudes de acceso, los PIN de estación y los dispositivos
  que ya iniciaron sesión funcionan como antes. **Desactivar** también deja de exigirlo.
- **Personas vinculadas** muestra la cuenta del proveedor de cada persona, cómo se vinculó y cuándo
  inició sesión por última vez. **Desvincular** quita el vínculo; no cierra la sesión de nadie, y se
  puede volver a vincular.
- **Eliminar** quita el proveedor y todos los vínculos. Nadie cierra sesión.

## Quién se vincula y cómo

- Cada persona vincula su propia cuenta en su ficha (**Vincular mi cuenta**): escribe su contraseña,
  y un código de su autenticador si usa verificación en dos pasos, y pasa al proveedor. Este es el
  camino de los administradores. Necesita una sesión abierta después de fijar la contraseña: tras
  fijar una primera contraseña, cierre sesión y vuelva a entrar con ella. Mientras **Exigir a todos
  menos a los administradores** esté activado, quien no sea administrador no puede iniciar sesión
  con contraseña, así que se le vincula por el correo que un administrador escribió en su ficha (el
  punto siguiente).
- Una persona sin contraseña (operadores, personas invitadas por teléfono) se vincula en su primer
  inicio de sesión por el correo de su ficha, si **Vincular personas por correo verificado** está
  activado. Solo cuenta un correo que escribió un administrador en la ficha. Un correo que escribió
  la propia persona nunca vincula: cámbielo en su ficha y pídale que inicie sesión de nuevo.
  Configuración, Seguridad lo indica cuando es el motivo de un inicio de sesión rechazado.
- A un administrador nunca se le vincula por correo. Si una persona está vinculada por correo y
  luego pasa a ser administradora, el vínculo deja de funcionar: desvincúlela y que vincule su propia
  cuenta.
- Desactive **Vincular personas por correo verificado** si su proveedor deja que las personas
  cambien su dirección sin verificarla (un Keycloak o Authentik de su red puede estar así).
- **Dejar entrar a personas nuevas como operadores** crea una persona con el rol de operador la
  primera vez que inicia sesión alguien con un correo de los dominios permitidos. Puede iniciar
  sesión y reportar problemas, nada más. Necesita al menos un dominio permitido y una planta. Déjelo
  desactivado salvo que quiera eso.

## Entra ID (Microsoft)

1. En el centro de administración de Entra abra Registros de aplicaciones y luego Nuevo registro.
   Elija "Solo cuentas de este directorio organizativo", plataforma **Web**, y pegue el **URI de
   redirección** de esta página.
2. Abra Certificados y secretos, cree un Nuevo secreto de cliente y copie su **Valor** (no su ID) en
   **Secreto de cliente**.
3. Abra Configuración de tokens, Agregar notificación opcional, tipo **ID**, y agregue **email** y
   **xms_edov**.
4. **URL del emisor** es https://login.microsoftonline.com/ seguido del ID de su directorio (inquilino)
   y /v2.0. **ID de cliente** es el ID de aplicación (cliente).

## Google Workspace

1. Google rechaza una dirección IP simple como redirección. Dé al servidor un nombre en su DNS,
   añádalo en Configuración, Servidor, Direcciones, y úselo como **Dirección de este servidor para
   iniciar sesión**.
2. En la consola de Google Cloud ponga la pantalla de consentimiento OAuth en **Interna** (ámbitos
   openid, email, profile), luego Credenciales, Crear credenciales, ID de cliente OAuth,
   "Aplicación web", y pegue el **URI de redirección** como URI de redirección autorizado.
3. **URL del emisor** es https://accounts.google.com. Ponga el dominio de su Workspace en **Dominios
   de correo permitidos**.

## Keycloak y Authentik

Cree un cliente (Keycloak: autenticación de cliente activada, flujo estándar activado; Authentik: un
proveedor OAuth2/OpenID con cliente confidencial), permita el **URI de redirección** y use la
dirección del emisor del realm o del proveedor como **URL del emisor**. Funcionan en su propia red
sin internet. Si usan un certificado de su propia autoridad, péguelo en **Autoridad certificadora**.

## Active Directory y LDAP

No se ofrece un inicio de sesión LDAP directo: la contraseña del directorio se escribiría en esta
página y pasaría por el servidor. Conecte el directorio a través del proveedor: Active Directory
sincronizado con Entra ID, o Keycloak (User Federation, LDAP) o Authentik (fuente LDAP) en su red, y
luego inicie sesión aquí con ese proveedor.

**Consejo:** si robaron el teléfono de una persona, revoque sus sesiones y dispositivos en
Configuración, Personas, restablezca su contraseña y desvincule su cuenta aquí.
