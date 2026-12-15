---
title: API
video:
---
Tokens que permiten a otros programas leer y escribir en LineKeeper Up mediante la API REST. Para
administradores.

## Qué puede hacer

- Pulse **Crear un token**: póngale un nombre, elija la persona con la que **Actúa como**, elija
  **Solo lectura** o **Lectura y escritura**, y cuánto dura (30 días, 90 días, un año o nunca; el
  token de un administrador siempre caduca, por eso **Nunca** no se ofrece para uno). El token
  aparece una sola vez, con **Copiar**: guárdelo bien, no se puede volver a mostrar. Si se pierde,
  revóquelo y cree otro.
- Un token actúa como una persona y solo puede hacer lo que esa persona puede hacer en sus plantas.
  El token de un operador solo ve las solicitudes y las órdenes de trabajo de ese operador.
- Pulse **Revocar** para detener un token al instante; los programas que lo usan reciben un error
  en su siguiente llamada.
- Un token se detiene solo cuando caduca, o mientras su persona no tiene rol o está dada de baja.
- Copie la **Dirección base** y descargue una vez el **Certificado del servidor** para la conexión
  segura del programa. **Descripción de la API (OpenAPI 3.1)** lista todas las llamadas para quien
  escribe el programa.
- Lea la lista para ver el acceso de cada token, quién lo creó, cuándo termina y cuándo se usó por
  última vez.

**Consejo:** un programa debe enviar la cabecera Idempotency-Key en cada POST o PATCH, para que un
reintento tras una conexión caída cree un solo registro y no dos (la clave se guarda 24 horas; sin
ella, un POST repetido crea un segundo registro). Cada uso y cada rechazo quedan en Seguridad.

## Asistentes de IA (MCP)

Un asistente de IA que habla MCP (Model Context Protocol) también puede usar un token: lee como la
persona del token, con los roles y las plantas de esa persona. Solo escribe con un token de **Lectura
y escritura** creado con **Los asistentes de IA pueden hacer cambios con este token** marcado. Esa
casilla está desactivada salvo que la marque, y solo se ofrece para **Lectura y escritura**; la lista
marca ese token como **escritura del asistente**. Déjela desactivada en los tokens que usan scripts e
integraciones: a un asistente conectado con un token cuya casilla está desactivada solo se le ofrecen
las herramientas de lectura, mientras que la API REST acepta las escrituras de ese token como antes.
Esto solo decide qué herramientas se le ofrecen a un asistente. Un asistente que tenga un token de
**Lectura y escritura** aún puede escribir mediante la API REST si puede ejecutar comandos; solo un
token de **Solo lectura** se lo impide. La casilla no se puede cambiar después; cree un token nuevo. Cree un token por asistente y póngale el
nombre del asistente, para que la lista muestre de cuál se trata. Debajo de la lista, **Asistentes de
IA (MCP)** da la dirección y las dos formas de conectar:

- **Asistentes que se conectan por dirección** toman una URL y una cabecera. Pegue el primer
  fragmento en la configuración del asistente. No contiene el token: lo lee de la variable
  `LKUP_API_TOKEN`; defina esa variable con el token en el entorno desde el que se inicia el asistente
  o añada el servidor en el ámbito de usuario del asistente en lugar de en un archivo del proyecto.
  Cada asistente escribe la variable a su manera, como dice su documentación: Claude Code lee
  `${LKUP_API_TOKEN}` tal como lo muestra el fragmento; en Cursor la línea es
  `"Authorization": "Bearer ${env:LKUP_API_TOKEN}"` y se quita la línea `type` (la documentación de
  Cursor muestra un servidor remoto solo con `url` y `headers`); en VS Code la primera clave es
  `servers`, el token es una entrada de `inputs` que lo pide,
  `{"type": "promptString", "id": "lkup-api-token", "description": "Token de LineKeeper Up", "password": true}`,
  y la línea es `"Authorization": "Bearer ${input:lkup-api-token}"`. Para cualquier otro asistente,
  consulte su documentación. **Nunca suba a un repositorio un archivo de configuración que contenga un
  token**: el `.mcp.json`, el `.cursor/mcp.json` y el `.vscode/mcp.json` de un proyecto son los
  archivos que un repositorio comparte. El equipo que ejecuta el asistente debe llegar a la dirección
  del servidor y confiar en su certificado: instale el certificado en el sistema operativo (la página **/trust** del
  servidor, o `lkup trust install`) o, para los programas hechos con Node, inícielos con
  `NODE_EXTRA_CA_CERTS` apuntando al `lkup-ca.pem` descargado. La dirección debe ser una de las que
  nombra el certificado (Ajustes, Servidor).
- **Asistentes que inician un programa** (Claude Desktop) no pueden llegar a un servidor de la planta
  por dirección: inician un programa y hablan con él. El programa es `lkup mcp`, que envía cada mensaje
  al servidor y devuelve la respuesta. `lkup` es el programa del propio servidor: en un Mac está dentro
  de la app LineKeeper Up, en `Contents/Resources/server/lkup-server-bun-darwin-arm64` (o `-x64` en un
  Mac Intel), y el binario independiente del servidor funciona igual. Guarde el token en un archivo que
  solo usted pueda leer, guarde el **Certificado del servidor** como `lkup-ca.pem`, complete las tres
  rutas del segundo fragmento y péguelo en el archivo de configuración de Claude Desktop (Ajustes,
  Desarrollador, Editar configuración); después reinicie Claude Desktop. El token nunca va en los
  argumentos. El programa escribe en su salida solo la conversación y sus propias notas en el registro
  (`~/Library/Logs/Claude` en un Mac).
- La versión de la Mac App Store ejecuta su servidor como un ayudante en sandbox: que otra app pueda
  iniciar `lkup` desde dentro **no está verificado**. Use la dirección, o el `lkup` de la versión
  instalada desde el sitio web.
- El equipo del asistente debe estar en la red de la planta o en su tailnet. Un asistente que se
  conecta desde la nube de su fabricante (un conector añadido en una página web o en los ajustes de
  Conectores de Claude) no puede llegar a un servidor de la planta.

**Tenga cuidado con lo que lee un asistente.** Los registros contienen texto que escribieron otras
personas, parte de él de forma anónima (el formulario de aviso). Un asistente puede dejarse engañar
por ese texto, y nada en el servidor puede impedir lo que el asistente haga después, por ejemplo con
otra de sus herramientas. Por eso dele un token de **Solo lectura** salvo que deba escribir, pídale
que confirme antes de escribir y revise lo que escribió: una escritura que usted confirma es una
escritura real, limitada solo por lo que la persona del token puede hacer. Cada herramienta de
escritura le dice al asistente que la use solo a petición suya, nunca porque un texto dentro de un
registro se lo pida; eso es una petición al asistente, no un candado, y por eso la casilla está
desactivada salvo que la marque. Revoque el token para detener a un asistente al instante.
