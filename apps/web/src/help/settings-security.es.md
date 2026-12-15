---
title: Seguridad
video:
---
Las reglas que aplica el servidor, quién debe iniciar sesión en dos pasos y un registro de quién
hizo qué. Para administradores.

## Qué puede hacer

- En **Inicio de sesión en dos pasos**, elija **Obligatorio para** (nadie, administradores, gerentes
  y administradores, o todos los que tienen contraseña; se recomienda administradores), vea quién lo
  tiene configurado y use **Restablecer** si alguien pierde su teléfono y sus códigos de
  recuperación. Configúrelo primero para usted. **Restablecer** pide su propia contraseña (y un
  código de su aplicación si tiene una) y tiene una casilla marcada, **Cerrar la sesión de esta
  persona en todos los dispositivos**. La tabla dice **Requiere restablecer** cuando no se puede
  leer la aplicación de autenticación de alguien (se restauró una copia sin las claves del
  servidor) y muestra **Inicio de sesión en dos pasos configurado al iniciar sesión, desde** una
  dirección para quien lo configuró al iniciar sesión (o configuró allí un teléfono nuevo); la
  línea se queda cuando después reemplaza la aplicación y solo desaparece con un **Restablecer**.
- **Dirección de las llaves de acceso** fija el único nombre en el que funcionan (Desactivada, o un
  nombre del certificado del servidor, mostrado como `https://nombre:puerto`); añada nombres en
  Configuración → Servidor → Direcciones. Una llave de acceso pertenece a ese nombre: solo se usa en
  un navegador abierto en él, y las hechas con otro nombre se conservan pero no se ofrecen. La tabla
  muestra cuántas **Llaves de acceso** tiene cada persona; **Restablecer** las quita junto con la
  aplicación de autenticación y los códigos de recuperación.
- En **Política**, vea la longitud mínima de la contraseña, los dígitos del PIN, cuánto duran las
  **Sesiones**, los **Intentos de inicio de sesión** permitidos, cuánto duran las invitaciones y el
  **Límite sin conexión** tras el cual un dispositivo debe iniciar sesión otra vez.
- Lea el **Registro de auditoría**: inicios de sesión y rechazos, dispositivos vinculados y
  revocados, contraseñas y PIN, invitaciones, copias de seguridad, ajustes de correo y Telegram, y
  documentos restringidos, del más reciente al más antiguo.
- Vea de cada evento cuándo ocurrió, quién lo hizo y desde qué dirección o dispositivo.
- Pulse **Actualizar** para cargar los eventos más recientes.

**Consejo:** el registro de auditoría vive solo en el servidor y nunca se sincroniza con teléfonos
ni navegadores. Si el último administrador pierde el teléfono y los códigos de recuperación, quien
tenga el PC del servidor ejecuta `lkup reset-second-factor` con el correo de la persona (en el Mac,
el servidor dentro de la aplicación: `Contents/Resources/server/lkup-server-bun-darwin-arm64`).
